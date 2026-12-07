import { useAccess } from "@admin/admin-access";
import EmploymentFormModal from "@admin/components/employment/EmploymentFormModal";
import OrganizationTreeSelector from "@admin/components/OrganizationTreeSelector";
import StatusTag from "@admin/components/StatusTag";
import EmploymentDetailDrawer from "@admin/pages/employments/components/EmploymentDetailDrawer";
import { type EmploymentVo, searchEmployments } from "@admin/services/employment";
import { resetTableToFirstPage, resolveEmptyPageFallback } from "@admin/utils/table-pagination";
import { PlusOutlined } from "@ant-design/icons";
import { type ActionType, PageContainer, type ProColumns, ProTable } from "@ant-design/pro-components";
import { type EmploymentStatus, getEmploymentStatusOptions, OPEN_EMPLOYMENT_STATUSES } from "@iam/contracts-core";
import { Alert, Button, Empty, Input, Select, Tag } from "antd";
import { type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";

type PresetFromUrl = {
  username?: string;
  name?: string;
  employmentId?: number;
};

type EmploymentFilters = {
  userText?: string;
  organizationOrgCode?: string;
  isPrimary?: boolean;
  status?: EmploymentStatus;
};

function parseQuery(search: string): PresetFromUrl {
  const params = new URLSearchParams(search);
  const username = params.get("username");
  const name = params.get("name");
  const employmentId = Number(params.get("employmentId"));
  return {
    ...(username ? { username, name: name ?? undefined } : {}),
    ...(Number.isInteger(employmentId) && employmentId > 0 ? { employmentId } : {}),
  };
}

function formatOrgPath(row: EmploymentVo) {
  const path = row.organization?.fullOrgPath?.map((node) => node.orgName).join(" / ");
  return path || row.organization?.assignedOrg?.orgName || "—";
}

function formatUser(row: EmploymentVo) {
  return `${row.user.name} (${row.user.username})`;
}

function formatPosition(row: EmploymentVo) {
  return `${row.position.posName} (${row.position.posCode})`;
}

export default function EmploymentsPage() {
  const access = useAccess();
  const actionRef = useRef<ActionType>(undefined);
  const tableRequestIdRef = useRef(0);

  useEffect(
    () => () => {
      tableRequestIdRef.current += 1;
    },
    [],
  );
  const [searchText, setSearchText] = useState("");
  const [filterRequest, setFilterRequest] = useState<{ filters: EmploymentFilters; revision: number }>({
    filters: {},
    revision: 0,
  });
  const { filters } = filterRequest;
  const [loadError, setLoadError] = useState<string>();

  const applyFilters = (next: SetStateAction<EmploymentFilters>) => {
    tableRequestIdRef.current += 1;
    resetTableToFirstPage(actionRef);
    setFilterRequest(({ filters, revision }) => ({
      filters: typeof next === "function" ? next(filters) : next,
      revision: revision + 1,
    }));
  };
  const searchOrgCodeRef = useRef<string | undefined>(undefined);
  const location = useLocation();

  const [formOpen, setFormOpen] = useState(false);
  const [formPresetUsername, setFormPresetUsername] = useState<string | null>(null);
  const [formPresetName, setFormPresetName] = useState<string | null>(null);
  const [formPresetOrgCode, setFormPresetOrgCode] = useState<string | null>(null);
  const [drawerId, setDrawerId] = useState<number | null>(null);

  useEffect(() => {
    searchOrgCodeRef.current = filters.organizationOrgCode;
  }, [filters.organizationOrgCode]);

  const getSearchOrgCode = useCallback(() => searchOrgCodeRef.current || null, []);

  // URL presets open either Employment detail or the create modal.
  useEffect(() => {
    const preset = parseQuery(location.search);
    // The route query is an external navigation source. Hydrate its UI snapshot
    // together so the requested destination opens consistently.
    if (preset.employmentId && access.canAccessEmployment) {
      setDrawerId(preset.employmentId);
    }
    if (preset.username && access.canCreateEmployment) {
      setFormPresetUsername(preset.username);
      setFormPresetName(preset.name ?? null);
      setFormPresetOrgCode(getSearchOrgCode());
      setFormOpen(true);
    }
  }, [access.canAccessEmployment, access.canCreateEmployment, getSearchOrgCode, location.search]);

  const columns: ProColumns<EmploymentVo>[] = [
    {
      title: "用户",
      dataIndex: "userText",
      render: (_, r) => formatUser(r),
      width: 160,
      fieldProps: { placeholder: "工号或姓名", maxLength: 128 },
    },
    {
      title: "组织",
      dataIndex: "organizationOrgCode",
      hideInTable: true,
      formItemRender: () => <OrganizationTreeSelector placeholder="请选择组织范围" />,
    },
    {
      title: "组织路径",
      dataIndex: ["organization", "assignedOrg", "orgName"],
      width: 260,
      search: false,
      render: (_, r) => formatOrgPath(r),
    },
    {
      title: "岗位",
      dataIndex: ["position", "posName"],
      width: 140,
      search: false,
      render: (_, r) => formatPosition(r),
    },
    {
      title: "主岗",
      dataIndex: "isPrimary",
      width: 80,
      valueEnum: {
        true: { text: "是" },
        false: { text: "否" },
      },
      render: (_, r) => (r.isPrimary ? <Tag>主岗</Tag> : null),
    },
    {
      title: "状态",
      dataIndex: "status",
      width: 100,
      valueType: "select",
      valueEnum: Object.fromEntries(getEmploymentStatusOptions().map((o) => [o.value, { text: o.label }])),
      render: (_, r) => <StatusTag domain="employment" status={r.status} />,
    },
    {
      title: "任职有效期",
      dataIndex: "startTime",
      width: 200,
      search: false,
      render: (_, r) => (
        <span>
          {r.startTime ?? "—"}
          {" ~ "}
          {r.endTime ?? "—"}
        </span>
      ),
    },
    {
      title: "操作",
      fixed: "right",
      valueType: "option",
      width: 80,
      render: (_, row) => [
        <Button key="view" type="link" size="small" style={{ paddingInline: 0 }} onClick={() => setDrawerId(row.id)}>
          查看
        </Button>,
      ],
    },
  ];

  return (
    <PageContainer title={false} breadcrumbRender={false}>
      {loadError && (
        <Alert
          type="error"
          showIcon
          title="雇佣列表加载失败"
          description={loadError}
          action={<Button onClick={() => actionRef.current?.reload()}>重试</Button>}
        />
      )}
      <ProTable<EmploymentVo, typeof filterRequest>
        className="iam-admin-list"
        defaultSize="small"
        actionRef={actionRef}
        rowKey="id"
        columns={columns}
        search={false}
        params={filterRequest}
        headerTitle={
          <div className="iam-admin-filters">
            <Input.Search
              className="iam-admin-search"
              aria-label="搜索雇佣用户"
              placeholder="搜索工号或姓名"
              maxLength={128}
              allowClear
              value={searchText}
              onChange={(event) => setSearchText(event.target.value)}
              onSearch={(value) => applyFilters((current) => ({ ...current, userText: value.trim() || undefined }))}
            />
            <div className="iam-admin-filter-fields">
              <fieldset style={{ width: 180, minWidth: 0, margin: 0, padding: 0, border: 0 }} aria-label="组织范围">
                <OrganizationTreeSelector
                  placeholder="全部组织"
                  value={filters.organizationOrgCode}
                  onChange={(organizationOrgCode) => applyFilters((current) => ({ ...current, organizationOrgCode }))}
                />
              </fieldset>
              <Select
                aria-label="主岗筛选"
                placeholder="全部岗位"
                allowClear
                value={filters.isPrimary === undefined ? undefined : String(filters.isPrimary)}
                options={[
                  { label: "主岗", value: "true" },
                  { label: "非主岗", value: "false" },
                ]}
                onChange={(value: string | undefined) =>
                  applyFilters((current) => ({
                    ...current,
                    isPrimary: value === undefined ? undefined : value === "true",
                  }))
                }
              />
              <Select
                aria-label="雇佣状态"
                placeholder="开放任职"
                allowClear
                value={filters.status}
                options={getEmploymentStatusOptions()}
                onChange={(status: EmploymentStatus | undefined) => applyFilters((current) => ({ ...current, status }))}
              />
            </div>
            {(filters.userText ||
              filters.organizationOrgCode ||
              filters.isPrimary !== undefined ||
              filters.status !== undefined) && (
              <Button
                type="link"
                onClick={() => {
                  setSearchText("");
                  applyFilters({});
                }}
              >
                清除筛选
              </Button>
            )}
          </div>
        }
        scroll={{ x: 1200 }}
        pagination={{ defaultPageSize: 20, hideOnSinglePage: true, showSizeChanger: true }}
        locale={{
          emptyText: (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={loadError ? "暂时无法显示雇佣" : "暂无雇佣"} />
          ),
        }}
        request={async ({
          current = 1,
          pageSize = 20,
          filters: { userText: text, status, isPrimary, organizationOrgCode },
        }) => {
          const requestId = ++tableRequestIdRef.current;
          const isLatestRequest = () => {
            const page = actionRef.current?.pageInfo;
            return requestId === tableRequestIdRef.current && page?.current === current && page.pageSize === pageSize;
          };
          try {
            const data = await searchEmployments({
              pageNum: current,
              pageSize,
              conditions: {
                fuzzyConditions: text ? { userText: text } : {},
                exactConditions: {
                  statuses: status !== undefined ? [status] : [...OPEN_EMPLOYMENT_STATUSES],
                  isPrimary,
                  organization: organizationOrgCode
                    ? { orgCodes: [organizationOrgCode], matchMode: "subtree" }
                    : undefined,
                },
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
          access.canCreateEmployment
            ? [
                <Button
                  key="create"
                  type="primary"
                  icon={<PlusOutlined aria-hidden />}
                  onClick={() => {
                    setFormPresetUsername(null);
                    setFormPresetOrgCode(getSearchOrgCode());
                    setFormOpen(true);
                  }}
                >
                  新增雇佣
                </Button>,
              ]
            : []
        }
      />

      <EmploymentFormModal
        open={formOpen}
        presetUsername={formPresetUsername}
        presetName={formPresetName}
        presetOrgCode={formPresetOrgCode}
        onOpenChange={(open) => {
          setFormOpen(open);
          if (!open) {
            setFormPresetUsername(null);
            setFormPresetName(null);
            setFormPresetOrgCode(null);
          }
        }}
        onSuccess={() => {
          setFormOpen(false);
          setFormPresetUsername(null);
          setFormPresetName(null);
          setFormPresetOrgCode(null);
          actionRef.current?.reload();
        }}
      />

      <EmploymentDetailDrawer
        open={drawerId !== null}
        employmentId={drawerId}
        onClose={() => setDrawerId(null)}
        onChanged={() => actionRef.current?.reload()}
      />
    </PageContainer>
  );
}
