import StatusTag from "@admin/components/StatusTag";
import { useKeyedLock } from "@admin/hooks/useKeyedLock";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import RoleDetailDrawer from "@admin/pages/roles/components/RoleDetailDrawer";
import RoleFormModal from "@admin/pages/roles/components/RoleFormModal";
import { requestClientOptions } from "@admin/pages/roles/role-selectors";
import { deleteRole, type RoleVo, searchRoles, updateRoleStatus } from "@admin/services/role";
import { resetTableToFirstPage, resolveEmptyPageFallback } from "@admin/utils/table-pagination";
import { PlusOutlined } from "@ant-design/icons";
import { type ActionType, PageContainer, type ProColumns, ProFormSelect, ProTable } from "@ant-design/pro-components";
import {
  getRoleStatusOptions,
  type RoleKind,
  type RoleStatus,
  type RoleType,
  roleKindToString,
  roleTypeOptions,
  roleTypeToString,
} from "@iam/contracts-core";
import { Button, Dropdown, Input, Modal, message, Select } from "antd";
import { type SetStateAction, useRef, useState } from "react";

type RoleFilters = { text?: string; clientCode?: string; roleType?: RoleType; status?: RoleStatus };

export default function RolesPage() {
  const actionRef = useRef<ActionType>(undefined);
  const tableRequests = useRequestSequence();
  const statusLock = useKeyedLock<string>();
  const [formOpen, setFormOpen] = useState(false);
  const [drawerRoleCode, setDrawerRoleCode] = useState<string | null>(null);
  const [drawerEditing, setDrawerEditing] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [filterRequest, setFilterRequest] = useState<{ filters: RoleFilters; revision: number }>({
    filters: {},
    revision: 0,
  });
  const { filters } = filterRequest;

  const applyFilters = (next: SetStateAction<RoleFilters>) => {
    tableRequests.invalidate();
    resetTableToFirstPage(actionRef);
    setFilterRequest(({ filters, revision }) => ({
      filters: typeof next === "function" ? next(filters) : next,
      revision: revision + 1,
    }));
  };

  const handleError = (err: unknown) => message.error(err instanceof Error ? err.message : "操作失败");

  const reload = () => actionRef.current?.reload();

  const onCreate = () => {
    setFormOpen(true);
  };

  const onEdit = (row: RoleVo) => {
    setDrawerEditing(true);
    setDrawerRoleCode(row.roleCode);
  };

  const onDelete = (row: RoleVo) => {
    Modal.confirm({
      title: `删除角色 ${row.roleName}？`,
      content: "仅无分配对象的角色可以删除，删除后不会再出现在角色列表中。",
      okType: "danger",
      onOk: async () => {
        try {
          const outcome = await deleteRole(row.roleCode);
          message.success(outcome.changed ? "角色已删除" : "无需修改");
          reload();
        } catch (err) {
          handleError(err);
        }
      },
    });
  };

  const onStatusChange = async (row: RoleVo, status: RoleStatus) => {
    const release = statusLock.tryAcquire(row.roleCode);
    if (!release) return;
    try {
      const outcome = await updateRoleStatus(row.roleCode, status);
      message.success(outcome.changed ? "状态已更新" : "无需修改");
      reload();
    } catch (err) {
      handleError(err);
    } finally {
      release();
    }
  };

  const columns: ProColumns<RoleVo>[] = [
    { title: "角色编码", dataIndex: "roleCode", width: 150 },
    { title: "角色名称", dataIndex: "roleName", width: 160 },
    {
      title: "角色形态",
      dataIndex: "roleKind",
      width: 100,
      renderText: (value: RoleKind) => roleKindToString[value],
    },
    {
      title: "角色归属",
      dataIndex: "roleType",
      width: 100,
      renderText: (value: RoleType) => roleTypeToString[value],
    },
    {
      title: "所属应用",
      dataIndex: "clientCode",
      width: 180,
      render: (_, row) => (row.client ? `${row.client.clientName}（${row.client.clientCode}）` : "无"),
    },
    {
      title: "状态",
      dataIndex: "status",
      width: 80,
      render: (_, row) => <StatusTag domain="role" status={row.status} />,
    },
    {
      title: "分配数",
      dataIndex: "assignmentCount",
      width: 80,
      align: "right",
    },
    {
      title: "创建时间",
      dataIndex: "createTime",
      width: 170,
      render: (_, row) => new Date(row.createTime).toLocaleString(),
    },
    {
      title: "操作",
      fixed: "right",
      valueType: "option",
      width: 200,
      render: (_, row) => [
        <Button
          key="detail"
          type="link"
          size="small"
          style={{ paddingInline: 0 }}
          onClick={() => {
            setDrawerEditing(false);
            setDrawerRoleCode(row.roleCode);
          }}
        >
          详情
        </Button>,
        <Button key="edit" type="link" size="small" style={{ paddingInline: 0 }} onClick={() => onEdit(row)}>
          编辑
        </Button>,
        <Dropdown
          key="status"
          disabled={statusLock.isLocked(row.roleCode)}
          menu={{
            items: getRoleStatusOptions()
              .filter((o) => o.value !== row.status)
              .map((o) => ({
                key: String(o.value),
                label: `切为「${o.label}」`,
                onClick: () => onStatusChange(row, o.value as RoleStatus),
              })),
          }}
        >
          <Button
            type="link"
            size="small"
            style={{ paddingInline: 0 }}
            loading={statusLock.isLocked(row.roleCode)}
            disabled={statusLock.isLocked(row.roleCode)}
          >
            状态
          </Button>
        </Dropdown>,
        <Button key="delete" type="link" size="small" danger style={{ paddingInline: 0 }} onClick={() => onDelete(row)}>
          删除
        </Button>,
      ],
    },
  ];

  return (
    <PageContainer title={false} breadcrumbRender={false}>
      <ProTable<RoleVo, typeof filterRequest>
        className="iam-admin-list"
        defaultSize="small"
        actionRef={actionRef}
        rowKey="roleCode"
        columns={columns}
        search={false}
        params={filterRequest}
        headerTitle={
          <div className="iam-admin-filters">
            <Input.Search
              className="iam-admin-search"
              aria-label="搜索角色"
              placeholder="搜索角色编码或名称"
              value={searchText}
              allowClear
              onChange={(event) => {
                setSearchText(event.target.value);
                if (!event.target.value) applyFilters((current) => ({ ...current, text: undefined }));
              }}
              onSearch={(text) => applyFilters((current) => ({ ...current, text: text.trim() || undefined }))}
            />
            <div className="iam-admin-filter-fields">
              <ProFormSelect
                noStyle
                request={requestClientOptions}
                debounceTime={300}
                fieldProps={{
                  "aria-label": "所属应用",
                  placeholder: "全部应用",
                  allowClear: true,
                  showSearch: true,
                  filterOption: false,
                  value: filters.clientCode,
                  onChange: (clientCode) => applyFilters((current) => ({ ...current, clientCode })),
                }}
              />
              <Select
                aria-label="角色归属"
                placeholder="全部归属"
                allowClear
                value={filters.roleType}
                options={roleTypeOptions}
                onChange={(roleType) => applyFilters((current) => ({ ...current, roleType }))}
              />
              <Select
                aria-label="角色状态"
                placeholder="全部状态"
                allowClear
                value={filters.status}
                options={getRoleStatusOptions()}
                onChange={(status) => applyFilters((current) => ({ ...current, status }))}
              />
            </div>
            {Object.values(filters).some((value) => value !== undefined) && (
              <Button
                type="text"
                onClick={() => {
                  setSearchText("");
                  applyFilters({});
                }}
              >
                重置
              </Button>
            )}
          </div>
        }
        scroll={{ x: 1240 }}
        pagination={{ defaultPageSize: 20, hideOnSinglePage: true, showSizeChanger: true }}
        request={async ({ current = 1, pageSize = 20, filters: { text, clientCode, roleType, status } }) => {
          const request = tableRequests.start();
          const isCurrentPageRequest = () => {
            const page = actionRef.current?.pageInfo;
            return request.isCurrent() && page?.current === current && page.pageSize === pageSize;
          };
          try {
            const data = await searchRoles({
              pageNum: current,
              pageSize,
              conditions: {
                fuzzyConditions: text ? { text } : {},
                exactConditions: { clientCode: clientCode || undefined, roleType, status },
              },
            });
            if (!isCurrentPageRequest()) return { success: false };
            const fallback = resolveEmptyPageFallback({
              current,
              pageSize,
              total: data.total,
              itemCount: data.result.length,
            });
            if (fallback !== null && fallback < current) {
              actionRef.current?.setPageInfo?.({ current: fallback, total: data.total });
              return { data: [], total: data.total, success: false };
            }
            return {
              data: data.result,
              total: data.total,
              success: true,
            };
          } catch (err) {
            if (!isCurrentPageRequest()) return { success: false };
            handleError(err);
            return { data: [], total: 0, success: false };
          }
        }}
        toolBarRender={() => [
          <Button key="create" type="primary" icon={<PlusOutlined />} onClick={onCreate}>
            新建角色
          </Button>,
        ]}
      />
      <RoleFormModal
        open={formOpen}
        onOpenChange={setFormOpen}
        onSuccess={(roleCode) => {
          setDrawerEditing(false);
          setDrawerRoleCode(roleCode);
          setFormOpen(false);
          reload();
        }}
      />
      <RoleDetailDrawer
        open={drawerRoleCode !== null}
        roleCode={drawerRoleCode}
        initialEditing={drawerEditing}
        onOpenChange={(open) => {
          if (!open) setDrawerRoleCode(null);
        }}
        onChanged={reload}
      />
    </PageContainer>
  );
}
