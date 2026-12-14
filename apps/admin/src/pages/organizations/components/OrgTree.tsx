import { adminTheme } from "@admin/constants/theme";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import type { OrganizationChildrenPage, OrganizationTreeNode } from "@admin/services/organization";
import type { RequestToken } from "@admin/utils/request-sequence";
import { getOrganizationStatusOptions } from "@iam/contracts-core";
import { Alert, Badge, Button, Empty, message, Spin, Tree } from "antd";
import type { DataNode } from "antd/es/tree";
import { useCallback, useEffect, useRef, useState } from "react";

type Props = {
  loadChildrenPage: (parentOrgCode: string | null, pageNum: number) => Promise<OrganizationChildrenPage>;
  selectedKey?: string;
  selectedPath?: readonly string[];
  onSelect: (orgCode: string) => void;
  reloadSeq?: number;
};

type TreeDataNode = DataNode & {
  children?: TreeDataNode[];
  item: { kind: "organization"; orgCode: string } | { kind: "more"; parentOrgCode: string | null; nextPage: number };
};

type Level = {
  nodes: OrganizationTreeNode[];
  pageNum: number;
  remaining: number;
};

const statusColorMap = Object.fromEntries(
  getOrganizationStatusOptions().map((o) => [
    o.value,
    o.color === "success" ? "green" : o.color === "warning" ? "gold" : "default",
  ]),
) as Record<number, "green" | "gold" | "default">;

function loadMoreKey(parentOrgCode: string | null, nextPage: number): string {
  return `__loadmore__:${parentOrgCode ?? ""}:${nextPage}`;
}

function appendPageAt(current: Level | undefined, page: OrganizationChildrenPage): Level {
  const nodes = new Map(current?.nodes.map((node) => [node.orgCode, node]));
  for (const node of page.result) nodes.set(node.orgCode, node);
  return {
    nodes: Array.from(nodes.values()),
    pageNum: page.pageNum,
    remaining: page.total - (page.pageNum - 1) * page.pageSize - page.result.length,
  };
}

function buildLevel(
  levels: ReadonlyMap<string | null, Level>,
  parentOrgCode: string | null,
  loadingMoreKeys: ReadonlySet<string>,
): TreeDataNode[] {
  const level = levels.get(parentOrgCode);
  if (!level) return [];
  const nodes: TreeDataNode[] = level.nodes.map((node) => ({
    key: node.orgCode,
    title: (
      <span>
        <Badge color={statusColorMap[node.status] ?? "default"} /> {node.orgName}
        <span style={{ color: "#999", marginLeft: 6 }}>({node.orgCode})</span>
      </span>
    ),
    isLeaf: node.isLeaf,
    item: { kind: "organization", orgCode: node.orgCode },
    children: levels.has(node.orgCode) ? buildLevel(levels, node.orgCode, loadingMoreKeys) : undefined,
  }));
  if (level.remaining > 0) {
    const nextPage = level.pageNum + 1;
    const key = loadMoreKey(parentOrgCode, nextPage);
    nodes.push({
      key,
      title: loadingMoreKeys.has(key) ? (
        <Spin size="small" aria-label="正在加载更多组织" />
      ) : (
        <span style={{ color: adminTheme.token.colorLink }}>{`加载更多（剩余 ${level.remaining} 条）`}</span>
      ),
      isLeaf: true,
      item: { kind: "more", parentOrgCode, nextPage },
    });
  }
  return nodes;
}

export default function OrgTree({ loadChildrenPage, selectedKey, selectedPath, onSelect, reloadSeq = 0 }: Props) {
  const [levels, setLevels] = useState<ReadonlyMap<string | null, Level>>(() => new Map());
  const levelsRef = useRef(levels);
  const previousLevelsRef = useRef(levels);
  const treeRequests = useRequestSequence();
  const currentGeneration = useRef<RequestToken>(undefined);
  const lastReloadSeqRef = useRef<number | null>(null);
  const pendingPages = useRef(new Map<string, Promise<Level | undefined>>());
  const [loading, setLoading] = useState(true);
  const [rootError, setRootError] = useState<string | null>(null);
  const [expandedKeys, setExpandedKeys] = useState<React.Key[]>([]);
  const [loadingMoreKeys, setLoadingMoreKeys] = useState<ReadonlySet<string>>(() => new Set());

  const loadPage = useCallback(
    async (parentOrgCode: string | null, pageNum: number, generation: RequestToken) => {
      if (!generation.isCurrent()) return;
      const level = levelsRef.current.get(parentOrgCode);
      if (level && level.pageNum >= pageNum) return level;
      const key = loadMoreKey(parentOrgCode, pageNum);
      const pending = pendingPages.current.get(key);
      if (pending) return pending;

      const request = loadChildrenPage(parentOrgCode, pageNum).then((page) => {
        if (!generation.isCurrent()) return;
        const next = appendPageAt(levelsRef.current.get(parentOrgCode), page);
        levelsRef.current = new Map(levelsRef.current).set(parentOrgCode, next);
        setLevels(levelsRef.current);
        return next;
      });
      pendingPages.current.set(key, request);
      try {
        return await request;
      } finally {
        if (generation.isCurrent()) pendingPages.current.delete(key);
      }
    },
    [loadChildrenPage],
  );

  const restoreLevel = useCallback(
    async (parentOrgCode: string | null, generation: RequestToken) => {
      const lastPage = previousLevelsRef.current.get(parentOrgCode)?.pageNum ?? 1;
      let level = await loadPage(parentOrgCode, 1, generation);
      while (level && level.remaining > 0 && level.pageNum < lastPage) {
        level = await loadPage(parentOrgCode, level.pageNum + 1, generation);
      }
    },
    [loadPage],
  );

  const reloadRoots = useCallback(async () => {
    const generation = treeRequests.start();
    currentGeneration.current = generation;
    if (levelsRef.current.size > 0) previousLevelsRef.current = levelsRef.current;
    levelsRef.current = new Map();
    pendingPages.current.clear();
    setLevels(levelsRef.current);
    setLoadingMoreKeys(new Set());
    setLoading(true);
    setRootError(null);
    try {
      await restoreLevel(null, generation);
    } catch (err) {
      if (!generation.isCurrent()) return;
      const error = err instanceof Error ? err.message : "加载组织树失败";
      setRootError(error);
      message.error(error);
    } finally {
      if (generation.isCurrent()) setLoading(false);
    }
  }, [restoreLevel, treeRequests]);

  useEffect(() => {
    if (lastReloadSeqRef.current === reloadSeq) return;
    lastReloadSeqRef.current = reloadSeq;
    void reloadRoots();
    return () => {
      lastReloadSeqRef.current = null;
      treeRequests.invalidate();
    };
  }, [reloadRoots, reloadSeq, treeRequests]);

  useEffect(() => {
    if (loading || rootError || !selectedPath?.length) return;
    const generation = currentGeneration.current;
    if (!generation) return;
    let cancelled = false;
    const isCurrent = () => !cancelled && generation.isCurrent();

    const findInLevel = async (parent: string | null, codes: readonly string[]) => {
      let level = levelsRef.current.get(parent) ?? (await loadPage(parent, 1, generation));
      while (isCurrent() && level) {
        const found = level.nodes.find((node) => codes.includes(node.orgCode));
        if (found || level.remaining <= 0) return found;
        level = await loadPage(parent, level.pageNum + 1, generation);
      }
    };

    const revealPath = async () => {
      const visibleRoot = await findInLevel(null, selectedPath);
      if (!visibleRoot || !isCurrent()) return;
      const ancestors: string[] = [];
      let parent = visibleRoot.orgCode;
      for (const code of selectedPath.slice(selectedPath.indexOf(parent) + 1)) {
        const child = await findInLevel(parent, [code]);
        if (!child || !isCurrent()) return;
        ancestors.push(parent);
        parent = child.orgCode;
      }
      if (ancestors.length) setExpandedKeys((keys) => Array.from(new Set([...keys, ...ancestors])));
    };

    void revealPath().catch((err: unknown) => {
      if (isCurrent()) message.error(err instanceof Error ? err.message : "展开组织路径失败");
    });
    return () => {
      cancelled = true;
    };
  }, [loadPage, loading, rootError, selectedPath]);

  const onLoadData = async ({ item }: TreeDataNode) => {
    if (item.kind !== "organization") return;
    const generation = currentGeneration.current;
    if (!generation) return;
    try {
      await restoreLevel(item.orgCode, generation);
    } catch (err) {
      if (!generation.isCurrent()) return;
      setExpandedKeys((keys) => keys.filter((key) => key !== item.orgCode));
      message.error(err instanceof Error ? err.message : "加载下级组织失败");
    }
  };

  const handleLoadMore = async (parentOrgCode: string | null, nextPage: number) => {
    const generation = currentGeneration.current;
    if (!generation) return;
    const key = loadMoreKey(parentOrgCode, nextPage);
    if (pendingPages.current.has(key)) return;
    setLoadingMoreKeys((keys) => new Set(keys).add(key));
    try {
      await loadPage(parentOrgCode, nextPage, generation);
    } catch (err) {
      if (generation.isCurrent()) message.error(err instanceof Error ? err.message : "加载更多组织失败");
    } finally {
      if (generation.isCurrent()) {
        setLoadingMoreKeys((keys) => {
          const next = new Set(keys);
          next.delete(key);
          return next;
        });
      }
    }
  };

  if (loading) return <Spin />;
  if (rootError) {
    return <Alert type="error" showIcon title={rootError} action={<Button onClick={reloadRoots}>重试</Button>} />;
  }

  const treeData = buildLevel(levels, null, loadingMoreKeys);
  if (treeData.length === 0) return <Empty description="暂无组织数据" />;

  return (
    <Tree<TreeDataNode>
      blockNode
      showLine
      treeData={treeData}
      selectedKeys={selectedKey ? [selectedKey] : []}
      expandedKeys={expandedKeys}
      loadedKeys={Array.from(levels.keys()).filter((key) => key !== null)}
      loadData={onLoadData}
      onExpand={setExpandedKeys}
      onSelect={(_, { node: { item } }) => {
        if (item.kind === "more") void handleLoadMore(item.parentOrgCode, item.nextPage);
        else onSelect(item.orgCode);
      }}
    />
  );
}
