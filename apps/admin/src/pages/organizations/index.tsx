import CustomAttributeDefinitionsDrawer from "@admin/features/custom-attributes/CustomAttributeDefinitionsDrawer";
import { useAccess } from "@admin/hooks/useAccess";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import OrgDetailPanel from "@admin/pages/organizations/components/OrgDetailPanel";
import OrgFormModal from "@admin/pages/organizations/components/OrgFormModal";
import OrgSearchPanel from "@admin/pages/organizations/components/OrgSearchPanel";
import OrgTree from "@admin/pages/organizations/components/OrgTree";
import {
  getOrganization,
  getOrganizationChildren,
  getOrganizationSelectorNodes,
  type OrganizationChildrenPage,
  type OrganizationDetailVo,
  type OrganizationSelectorNode,
} from "@admin/services/organization";
import { PlusOutlined } from "@ant-design/icons";
import { PageContainer } from "@ant-design/pro-components";
import { Button, Card, Col, message, Row, Space } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import styles from "./OrganizationsPage.module.less";

type FormState =
  | { open: false }
  | { open: true; mode: "create-root" }
  | { open: true; mode: "create-child"; parentCode: string }
  | { open: true; mode: "edit"; initialValues: OrganizationDetailVo };

const DETAIL_CHILDREN_DEFAULT_SIZE = 20;
const firstChildrenPage = { pageNum: 1, pageSize: DETAIL_CHILDREN_DEFAULT_SIZE };

export default function OrganizationsPage() {
  const access = useAccess();
  const [attributeDefinitionsOpen, setAttributeDefinitionsOpen] = useState(false);
  const [selectedCode, setSelectedCode] = useState<string | undefined>();
  const selectedCodeRef = useRef<string | undefined>(undefined);
  const [selectedPath, setSelectedPath] = useState<string[]>([]);
  const [formState, setFormState] = useState<FormState>({ open: false });

  const [detailData, setDetailData] = useState<
    (OrganizationDetailVo & { fullPath: OrganizationSelectorNode["fullPath"] }) | null
  >(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailChildrenPage, setDetailChildrenPage] = useState<OrganizationChildrenPage | null>(null);
  const [detailChildrenLoading, setDetailChildrenLoading] = useState(false);
  const childrenPaginationRef = useRef(firstChildrenPage);
  const detailRequests = useRequestSequence();
  const childrenRequests = useRequestSequence();

  const [treeReloadSeq, setTreeReloadSeq] = useState(0);

  const loadChildrenPage = useCallback(
    (parentOrgCode: string | null, pageNum: number) => getOrganizationChildren(parentOrgCode, pageNum, 50),
    [],
  );

  const loadDetail = useCallback(
    async (orgCode: string) => {
      const request = detailRequests.start();
      setDetailLoading(true);
      setDetailError(null);
      try {
        const [d, nodes] = await Promise.all([getOrganization(orgCode), getOrganizationSelectorNodes({ orgCode })]);
        if (!request.isCurrent()) return;
        const fullPath = nodes.find((node) => node.orgCode === orgCode)?.fullPath ?? [];
        setDetailData({ ...d, fullPath });
        const path = fullPath.map((node) => node.orgCode);
        setSelectedPath((current) =>
          current.length === path.length && current.every((code, index) => code === path[index]) ? current : path,
        );
      } catch (err) {
        if (!request.isCurrent()) return;
        setDetailData(null);
        setDetailError(err instanceof Error ? err.message : "加载组织详情失败");
      } finally {
        if (request.isCurrent()) setDetailLoading(false);
      }
    },
    [detailRequests],
  );

  const loadDetailChildren = useCallback(
    async (orgCode: string, pageNum: number, pageSize: number) => {
      const request = childrenRequests.start();
      setDetailChildrenLoading(true);
      try {
        const page = await getOrganizationChildren(orgCode, pageNum, pageSize);
        if (request.isCurrent()) setDetailChildrenPage(page);
      } catch (err) {
        if (!request.isCurrent()) return;
        setDetailChildrenPage(null);
        message.error(err instanceof Error ? err.message : "加载下级组织失败");
      } finally {
        if (request.isCurrent()) setDetailChildrenLoading(false);
      }
    },
    [childrenRequests],
  );

  useEffect(
    () => () => {
      selectedCodeRef.current = undefined;
    },
    [],
  );

  const retryDetail = () => {
    if (selectedCodeRef.current) void loadDetail(selectedCodeRef.current);
  };

  const selectOrganization = (orgCode: string) => {
    if (orgCode === selectedCodeRef.current) {
      if (!detailData && !detailLoading) retryDetail();
      return;
    }
    selectedCodeRef.current = orgCode;
    setSelectedCode(orgCode);
    setSelectedPath([]);
    setDetailData(null);
    setDetailChildrenPage(null);
    childrenPaginationRef.current = firstChildrenPage;
    void loadDetail(orgCode);
    void loadDetailChildren(orgCode, firstChildrenPage.pageNum, firstChildrenPage.pageSize);
  };

  const onDetailChildrenPageChange = (pageNum: number, pageSize: number) => {
    if (!selectedCode) return;
    childrenPaginationRef.current = { pageNum, pageSize };
    void loadDetailChildren(selectedCode, pageNum, pageSize);
  };

  const refreshAll = () => {
    setTreeReloadSeq((s) => s + 1);
    const orgCode = selectedCodeRef.current;
    if (orgCode) {
      const { pageNum, pageSize } = childrenPaginationRef.current;
      void loadDetail(orgCode);
      void loadDetailChildren(orgCode, pageNum, pageSize);
    }
  };

  const onDetailChanged = (orgCode: string) => {
    if (orgCode !== selectedCodeRef.current) {
      refreshAll();
      return;
    }
    detailRequests.invalidate();
    childrenRequests.invalidate();
    selectedCodeRef.current = undefined;
    setDetailData(null);
    setDetailError(null);
    setDetailLoading(false);
    setDetailChildrenPage(null);
    setDetailChildrenLoading(false);
    childrenPaginationRef.current = firstChildrenPage;
    setSelectedCode(undefined);
    setSelectedPath([]);
    setTreeReloadSeq((s) => s + 1);
  };

  return (
    <PageContainer title={false} breadcrumbRender={false} className={styles.page}>
      <Row gutter={[16, 16]} align="top">
        <Col xs={24} lg={8} xl={7}>
          <Card size="small" className={styles.tree} title="组织树">
            <div className={styles["tree-content"]}>
              <Space orientation="vertical" size={12} style={{ width: "100%" }}>
                <OrgSearchPanel onSelect={selectOrganization} />
                <OrgTree
                  loadChildrenPage={loadChildrenPage}
                  selectedKey={selectedCode}
                  selectedPath={selectedPath}
                  onSelect={selectOrganization}
                  reloadSeq={treeReloadSeq}
                />
              </Space>
            </div>
            {access.canCreateOrganizationRoot && (
              <div className={styles["tree-footer"]}>
                <Button
                  type="text"
                  className={styles["create-root"]}
                  icon={<PlusOutlined aria-hidden />}
                  onClick={() => setFormState({ open: true, mode: "create-root" })}
                >
                  新建根组织
                </Button>
                <Button type="text" onClick={() => setAttributeDefinitionsOpen(true)}>
                  自定义属性
                </Button>
              </div>
            )}
          </Card>
        </Col>
        <Col xs={24} lg={16} xl={17}>
          <Card size="small" styles={{ body: { padding: 0 } }}>
            <OrgDetailPanel
              key={detailData?.id ?? selectedCode}
              loading={detailLoading}
              detail={detailData}
              selectedCode={selectedCode}
              detailError={detailError}
              retryDetail={retryDetail}
              pathLabel={detailData?.fullPath.map((node) => `${node.orgCode}（${node.orgName}）`).join(" / ")}
              childrenPage={detailChildrenPage}
              childrenLoading={detailChildrenLoading}
              onChildrenPageChange={onDetailChildrenPageChange}
              onEdit={() => {
                if (detailData) {
                  setFormState({
                    open: true,
                    mode: "edit",
                    initialValues: detailData,
                  });
                }
              }}
              onCreateChild={(parentCode) => {
                setFormState({ open: true, mode: "create-child", parentCode });
              }}
              onSelectChild={selectOrganization}
              onChanged={refreshAll}
              onInvalidated={onDetailChanged}
            />
          </Card>
        </Col>
      </Row>

      {access.canCreateOrganizationRoot && (
        <CustomAttributeDefinitionsDrawer
          entityType="organization"
          open={attributeDefinitionsOpen}
          onClose={() => {
            setAttributeDefinitionsOpen(false);
            retryDetail();
          }}
        />
      )}
      {formState.open && (
        <OrgFormModal
          canManageCustomAttributes={access.canCreateOrganizationRoot}
          open
          mode={formState.mode}
          initialValues={formState.mode === "edit" ? formState.initialValues : null}
          parentCode={formState.mode === "create-child" ? formState.parentCode : null}
          onOpenChange={(open) => {
            if (!open) setFormState((current) => (current === formState ? { open: false } : current));
          }}
          onSuccess={refreshAll}
        />
      )}
    </PageContainer>
  );
}
