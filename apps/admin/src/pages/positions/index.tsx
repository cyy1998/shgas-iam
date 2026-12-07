import { useAccess } from "@admin/admin-access";
import CustomAttributeDefinitionsDrawer from "@admin/components/custom-attributes/CustomAttributeDefinitionsDrawer";
import CustomAttributeDetails from "@admin/components/custom-attributes/CustomAttributeDetails";
import StatusTag from "@admin/components/StatusTag";
import PositionFormModal from "@admin/pages/positions/components/PositionFormModal";
import {
  deletePosition,
  getPosition,
  type PositionDetailVo,
  type PositionVo,
  searchPositions,
  updatePositionStatus,
} from "@admin/services/position";
import { resetTableToFirstPage, resolveEmptyPageFallback } from "@admin/utils/table-pagination";
import { PlusOutlined } from "@ant-design/icons";
import { type ActionType, PageContainer, type ProColumns, ProTable } from "@ant-design/pro-components";
import { getPositionStatusOptions } from "@iam/contracts-core";
import { Alert, Button, Descriptions, Drawer, Dropdown, Empty, Input, Modal, message } from "antd";
import { type SetStateAction, useEffect, useRef, useState } from "react";

type PositionFilters = { text?: string };
type PositionOpenRequest = { posCode: string; mode: "details" | "edit" };

export default function PositionsPage() {
  const access = useAccess();
  const actionRef = useRef<ActionType>(undefined);
  const tableRequestIdRef = useRef(0);
  const openRequestIdRef = useRef(0);
  const statusRequests = useRef(new Set<string>());

  useEffect(
    () => () => {
      tableRequestIdRef.current += 1;
      openRequestIdRef.current += 1;
    },
    [],
  );
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<PositionDetailVo | null>(null);
  const [detail, setDetail] = useState<PositionDetailVo | null>(null);
  const [loadingPosition, setLoadingPosition] = useState<PositionOpenRequest | null>(null);
  const [changingStatus, setChangingStatus] = useState<ReadonlySet<string>>(() => new Set());
  const [attributeDefinitionsOpen, setAttributeDefinitionsOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [filterRequest, setFilterRequest] = useState<{ filters: PositionFilters; revision: number }>({
    filters: {},
    revision: 0,
  });
  const [loadError, setLoadError] = useState<string>();

  const applyFilters = (next: SetStateAction<PositionFilters>) => {
    tableRequestIdRef.current += 1;
    resetTableToFirstPage(actionRef);
    setFilterRequest(({ filters, revision }) => ({
      filters: typeof next === "function" ? next(filters) : next,
      revision: revision + 1,
    }));
  };

  const handleError = (err: unknown) => {
    message.error(err instanceof Error ? err.message : "操作失败");
  };

  const cancelPositionRequest = () => {
    openRequestIdRef.current += 1;
    setLoadingPosition(null);
  };

  const isOpening = (posCode: string, mode: PositionOpenRequest["mode"]) =>
    loadingPosition?.posCode === posCode && loadingPosition.mode === mode;

  const openPosition = async (posCode: string, mode: PositionOpenRequest["mode"]) => {
    if (isOpening(posCode, mode)) return;
    const requestId = ++openRequestIdRef.current;
    setLoadingPosition({ posCode, mode });
    try {
      const position = await getPosition(posCode);
      if (requestId !== openRequestIdRef.current) return;
      if (mode === "edit") {
        setEditing(position);
        setModalOpen(true);
      } else {
        setDetail(position);
      }
    } catch (error) {
      if (requestId === openRequestIdRef.current) handleError(error);
    } finally {
      if (requestId === openRequestIdRef.current) setLoadingPosition(null);
    }
  };

  const onDelete = (row: PositionVo) => {
    Modal.confirm({
      title: `删除岗位 ${row.posName}？`,
      content: "软删除后不会出现在列表中，如需恢复请联系管理员。",
      okType: "danger",
      onOk: async () => {
        try {
          const outcome = await deletePosition(row.posCode);
          message.success(outcome.changed ? "已删除" : "无需修改");
          actionRef.current?.reload();
        } catch (err) {
          handleError(err);
        }
      },
    });
  };

  const onStatusChange = async (row: PositionVo, status: number) => {
    if (statusRequests.current.has(row.posCode)) return;
    statusRequests.current.add(row.posCode);
    setChangingStatus(new Set(statusRequests.current));
    try {
      try {
        const outcome = await updatePositionStatus(row.posCode, status);
        message.success(outcome.changed ? "状态已更新" : "无需修改");
      } catch (err) {
        handleError(err);
        return;
      }
      try {
        await actionRef.current?.reload();
      } catch {
        message.warning("操作已完成，但列表刷新失败");
      }
    } finally {
      statusRequests.current.delete(row.posCode);
      setChangingStatus(new Set(statusRequests.current));
    }
  };

  const columns: ProColumns<PositionVo>[] = [
    { title: "岗位编码", dataIndex: "posCode", width: 150, search: false },
    { title: "岗位名称", dataIndex: "posName", width: 180, search: false },
    { title: "描述", dataIndex: "description", ellipsis: true, search: false },
    {
      title: "状态",
      dataIndex: "status",
      width: 80,
      search: false,
      render: (_, row) => <StatusTag domain="position" status={row.status} />,
    },
    { title: "雇佣人数", dataIndex: "memberNumber", width: 90, align: "right", search: false },
    {
      title: "操作",
      fixed: "right",
      valueType: "option",
      width: 200,
      render: (_, row) =>
        [
          <Button
            key="details"
            type="link"
            size="small"
            style={{ paddingInline: 0 }}
            loading={isOpening(row.posCode, "details")}
            onClick={() => openPosition(row.posCode, "details")}
          >
            详情
          </Button>,
          access.canEditPosition && (
            <Button
              key="edit"
              type="link"
              size="small"
              style={{ paddingInline: 0 }}
              loading={isOpening(row.posCode, "edit")}
              onClick={() => openPosition(row.posCode, "edit")}
            >
              编辑
            </Button>
          ),
          access.canChangePositionStatus && (
            <Dropdown
              key="status"
              disabled={changingStatus.has(row.posCode)}
              menu={{
                items: getPositionStatusOptions()
                  .filter((o) => o.value !== row.status)
                  .map((o) => ({
                    key: String(o.value),
                    label: `切为「${o.label}」`,
                    onClick: () => onStatusChange(row, o.value),
                  })),
              }}
            >
              <Button
                type="link"
                size="small"
                style={{ paddingInline: 0 }}
                loading={changingStatus.has(row.posCode)}
                disabled={changingStatus.has(row.posCode)}
              >
                状态
              </Button>
            </Dropdown>
          ),
          access.canDeletePosition && (
            <Button
              key="delete"
              type="link"
              size="small"
              danger
              style={{ paddingInline: 0 }}
              onClick={() => onDelete(row)}
            >
              删除
            </Button>
          ),
        ].filter(Boolean),
    },
  ];

  return (
    <PageContainer title={false} breadcrumbRender={false}>
      {loadError && (
        <Alert
          type="error"
          showIcon
          title="岗位列表加载失败"
          description={loadError}
          action={<Button onClick={() => actionRef.current?.reload()}>重试</Button>}
        />
      )}
      <ProTable<PositionVo, typeof filterRequest>
        className="iam-admin-list"
        defaultSize="small"
        actionRef={actionRef}
        rowKey="posCode"
        columns={columns}
        search={false}
        params={filterRequest}
        headerTitle={
          <div className="iam-admin-filters">
            <Input.Search
              className="iam-admin-search"
              aria-label="搜索岗位"
              placeholder="搜索岗位编码或名称"
              allowClear
              value={searchText}
              onChange={(event) => {
                setSearchText(event.target.value);
                if (!event.target.value) applyFilters({});
              }}
              onSearch={(value) => {
                const text = value.trim();
                applyFilters(text ? { text } : {});
              }}
            />
          </div>
        }
        scroll={{ x: 760 }}
        pagination={{ defaultPageSize: 20, hideOnSinglePage: true, showSizeChanger: true }}
        locale={{
          emptyText: (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={loadError ? "暂时无法显示岗位" : "暂无岗位"} />
          ),
        }}
        request={async ({ current = 1, pageSize = 20, filters: { text } }) => {
          const requestId = ++tableRequestIdRef.current;
          const isLatestRequest = () => {
            const page = actionRef.current?.pageInfo;
            return requestId === tableRequestIdRef.current && page?.current === current && page.pageSize === pageSize;
          };
          try {
            const data = await searchPositions({
              pageNum: current,
              pageSize,
              conditions: {
                fuzzyConditions: text ? { text } : {},
                exactConditions: {},
              },
            });
            if (!isLatestRequest()) return { success: false };
            const lastPage = resolveEmptyPageFallback({
              current,
              pageSize,
              total: data.total,
              itemCount: data.result.length,
            });
            if (lastPage !== null && lastPage < current) {
              actionRef.current?.setPageInfo?.({ current: lastPage });
              return { success: false };
            }
            setLoadError(undefined);
            return {
              data: data.result,
              total: data.total,
              success: true,
            };
          } catch (err) {
            if (!isLatestRequest()) return { success: false };
            setLoadError(err instanceof Error ? err.message : "请稍后重试");
            return { data: [], total: 0, success: false };
          }
        }}
        toolBarRender={() =>
          [
            access.canEditPosition && (
              <Button key="custom-attributes" onClick={() => setAttributeDefinitionsOpen(true)}>
                自定义属性
              </Button>
            ),
            access.canCreatePosition && (
              <Button
                key="create"
                type="primary"
                icon={<PlusOutlined aria-hidden />}
                onClick={() => {
                  cancelPositionRequest();
                  setEditing(null);
                  setModalOpen(true);
                }}
              >
                新建岗位
              </Button>
            ),
          ].filter(Boolean)
        }
      />
      {access.canEditPosition && (
        <CustomAttributeDefinitionsDrawer
          entityType="position"
          open={attributeDefinitionsOpen}
          onClose={() => setAttributeDefinitionsOpen(false)}
        />
      )}
      <Drawer
        title="岗位详情"
        open={detail !== null}
        onClose={() => {
          cancelPositionRequest();
          setDetail(null);
        }}
      >
        {detail && (
          <>
            <Descriptions
              column={1}
              items={[
                { key: "code", label: "岗位编码", children: detail.posCode },
                { key: "name", label: "岗位名称", children: detail.posName },
                { key: "description", label: "描述", children: detail.description ?? "—" },
                { key: "status", label: "状态", children: <StatusTag domain="position" status={detail.status} /> },
                { key: "members", label: "雇佣人数", children: detail.memberNumber },
              ]}
            />
            <CustomAttributeDetails
              definitions={detail.customAttributeDefinitions ?? []}
              values={detail.customAttributes ?? {}}
            />
          </>
        )}
      </Drawer>
      <PositionFormModal
        key={editing ? `edit:${editing.posCode}` : "create"}
        canManageCustomAttributes={access.canEditPosition}
        open={modalOpen}
        initialValues={editing}
        onOpenChange={(open) => {
          if (!open) cancelPositionRequest();
          setModalOpen(open);
        }}
        afterClose={() => {
          if (!modalOpen) setEditing(null);
        }}
        onSuccess={() => actionRef.current?.reload()}
      />
    </PageContainer>
  );
}
