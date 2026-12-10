import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import { getOrganizationSelectorNodes, type OrganizationSelectorNode } from "@admin/services/organization";
import { OrganizationStatus, type OrganizationType } from "@iam/contracts-core";
import type { TreeSelectProps } from "antd";
import { message, TreeSelect } from "antd";
import { useEffect, useMemo, useRef, useState } from "react";

type TreeNode = NonNullable<TreeSelectProps["treeData"]>[number];
const DEFAULT_SELECTABLE_STATUSES = [OrganizationStatus.Enable];

function parseOrganizationStatusesKey(key: string): OrganizationStatus[] {
  return key ? key.split("|").map((status) => Number(status) as OrganizationStatus) : [];
}

function parseOrganizationTypesKey(key: string | null): OrganizationType[] | undefined {
  if (key === null) return undefined;
  return key ? (key.split("|") as OrganizationType[]) : [];
}

type Props = {
  value?: string;
  onChange?: (value?: string) => void;
  placeholder?: string;
  disabled?: boolean;
  visibleStatuses?: OrganizationStatus[];
  selectableOrgTypes?: OrganizationType[];
  selectableStatuses?: OrganizationStatus[];
};

function toTreeNode(node: OrganizationSelectorNode): TreeNode {
  return {
    title: `${node.orgName} (${node.orgCode})`,
    value: node.orgCode,
    key: node.orgCode,
    isLeaf: node.isLeaf,
    selectable: node.selectable,
  };
}

function buildTree(
  nodes: OrganizationSelectorNode[],
  childrenByParent: ReadonlyMap<string, OrganizationSelectorNode[]>,
): TreeNode[] {
  return nodes.map((node) => {
    const children = childrenByParent.get(node.orgCode);
    return children ? { ...toTreeNode(node), children: buildTree(children, childrenByParent) } : toTreeNode(node);
  });
}

function containsNode(nodes: TreeNode[], value: string): boolean {
  return nodes.some((node) => node.value === value || (node.children && containsNode(node.children, value)));
}

type SearchState = { text: string; status: "idle" | "loading" } | { text: string; status: "ready"; nodes: TreeNode[] };

const closedSearch: SearchState = { text: "", status: "idle" };

export default function OrganizationTreeSelector(props: Props) {
  const scopeKey = JSON.stringify([
    props.visibleStatuses ?? DEFAULT_SELECTABLE_STATUSES,
    props.selectableOrgTypes ?? null,
    props.selectableStatuses ?? DEFAULT_SELECTABLE_STATUSES,
  ]);
  return <OrganizationTreeSelectorContent key={scopeKey} {...props} />;
}

function OrganizationTreeSelectorContent({
  value,
  onChange,
  placeholder = "请选择组织",
  disabled,
  visibleStatuses,
  selectableOrgTypes,
  selectableStatuses,
}: Props) {
  const [roots, setRoots] = useState<OrganizationSelectorNode[]>([]);
  const [childrenByParent, setChildrenByParent] = useState(new Map<string, OrganizationSelectorNode[]>());
  const [selectedNode, setSelectedNode] = useState<OrganizationSelectorNode>();
  const [search, setSearch] = useState<SearchState>(closedSearch);
  const [loadedBaseQuery, setLoadedBaseQuery] = useState<object | null>(null);
  const activeRef = useRef(true);
  const searchRequests = useRequestSequence();

  const visibleStatusesKey = (visibleStatuses ?? DEFAULT_SELECTABLE_STATUSES).join("|");
  const selectableOrgTypesKey = selectableOrgTypes?.join("|") ?? null;
  const selectableStatusesKey = (selectableStatuses ?? DEFAULT_SELECTABLE_STATUSES).join("|");

  const baseQuery = useMemo(
    () => ({
      visibleStatuses: parseOrganizationStatusesKey(visibleStatusesKey),
      selectableOrgTypes: parseOrganizationTypesKey(selectableOrgTypesKey),
      selectableStatuses: parseOrganizationStatusesKey(selectableStatusesKey),
    }),
    [selectableOrgTypesKey, selectableStatusesKey, visibleStatusesKey],
  );
  const loading = loadedBaseQuery !== baseQuery;
  const treeData = useMemo(() => {
    const nodes = buildTree(roots, childrenByParent);
    if (selectedNode && selectedNode.orgCode === value && !containsNode(nodes, value)) {
      return [...buildTree([selectedNode], childrenByParent), ...nodes];
    }
    return nodes;
  }, [roots, childrenByParent, selectedNode, value]);

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    getOrganizationSelectorNodes({
      ...baseQuery,
      parentOrgCode: null,
      pageSize: 100,
    })
      .then((nodes) => {
        if (!cancelled) setRoots(nodes);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          message.error(err instanceof Error ? err.message : "加载组织树失败");
        }
      })
      .finally(() => {
        if (!cancelled) setLoadedBaseQuery(baseQuery);
      });
    return () => {
      cancelled = true;
    };
  }, [baseQuery]);

  useEffect(() => {
    setSelectedNode(undefined);
    if (!value) return;

    let cancelled = false;
    getOrganizationSelectorNodes({
      ...baseQuery,
      orgCode: value,
      pageSize: 1,
    })
      .then(([node]) => {
        if (!cancelled) setSelectedNode(node);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          message.error(err instanceof Error ? err.message : "加载组织失败");
        }
      });

    return () => {
      cancelled = true;
    };
  }, [baseQuery, value]);

  const loadData: TreeSelectProps["loadData"] = async (node) => {
    const parentOrgCode = String(node.value);
    try {
      const children = await getOrganizationSelectorNodes({ ...baseQuery, parentOrgCode, pageSize: 200 });
      if (activeRef.current) {
        setChildrenByParent((previous) => new Map(previous).set(parentOrgCode, children));
      }
    } catch (error) {
      if (activeRef.current) {
        message.error(error instanceof Error ? error.message : "加载下级组织失败");
      }
      throw error;
    }
  };

  const clearSearch = () => {
    searchRequests.invalidate();
    setSearch(closedSearch);
  };

  const onSearch = async (text: string) => {
    const request = searchRequests.start();
    const keyword = text.trim();
    if (!keyword) {
      setSearch({ text, status: "idle" });
      return;
    }
    setSearch({ text, status: "loading" });
    try {
      const nodes = await getOrganizationSelectorNodes({
        ...baseQuery,
        text: keyword,
        pageSize: 80,
      });
      if (activeRef.current && request.isCurrent()) {
        setSearch({ text, status: "ready", nodes: nodes.map((node) => ({ ...toTreeNode(node), isLeaf: true })) });
      }
    } catch (error) {
      if (activeRef.current && request.isCurrent()) {
        message.error(error instanceof Error ? error.message : "搜索组织失败");
        setSearch({ text, status: "ready", nodes: [] });
      }
    }
  };

  return (
    <TreeSelect<string | undefined>
      value={value}
      onChange={(next) => {
        clearSearch();
        onChange?.(next);
      }}
      onOpenChange={(open) => {
        if (!open) clearSearch();
      }}
      disabled={disabled}
      loading={loading || search.status === "loading"}
      allowClear
      showSearch={{ searchValue: search.text, filterTreeNode: false, onSearch }}
      treeLine
      loadData={loadData}
      treeData={search.status === "idle" ? treeData : search.status === "ready" ? search.nodes : []}
      placeholder={placeholder}
      popupMatchSelectWidth={480}
      popupAlign={{ overflow: { adjustX: true, adjustY: true, shiftX: 16 } }}
      styles={{ popup: { root: { minWidth: 0, maxWidth: "calc(100vw - 32px)" } } }}
      style={{ width: "100%" }}
    />
  );
}
