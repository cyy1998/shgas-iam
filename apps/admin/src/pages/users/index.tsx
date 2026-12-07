import { useAccess } from "@admin/admin-access";
import CustomAttributeDefinitionsDrawer from "@admin/components/custom-attributes/CustomAttributeDefinitionsDrawer";
import StatusTag from "@admin/components/StatusTag";
import UserDetailDrawer from "@admin/pages/users/components/UserDetailDrawer";
import UserFormModal from "@admin/pages/users/components/UserFormModal";
import { searchUsers, type UserVo } from "@admin/services/user";
import { resetTableToFirstPage, resolveEmptyPageFallback } from "@admin/utils/table-pagination";
import { FilterOutlined, PlusOutlined } from "@ant-design/icons";
import { type ActionType, PageContainer, type ProColumns, ProTable } from "@ant-design/pro-components";
import { getUserStatusOptions, getUserTypeOptions, type UserStatus, type UserType } from "@iam/contracts-core";
import { Alert, Button, Empty, Grid, Input, Select } from "antd";
import { type SetStateAction, useEffect, useRef, useState } from "react";
import styles from "./UsersPage.module.less";

type UserFilters = { user?: string; status?: UserStatus; userType?: UserType };

export default function UsersPage() {
  const access = useAccess();
  const screens = Grid.useBreakpoint();
  const actionRef = useRef<ActionType>(undefined);
  const tableRequestIdRef = useRef(0);

  useEffect(
    () => () => {
      tableRequestIdRef.current += 1;
    },
    [],
  );
  const [createFormOpen, setCreateFormOpen] = useState(false);
  const [definitionsOpen, setDefinitionsOpen] = useState(false);
  const [drawerUsername, setDrawerUsername] = useState<string | null>(null);
  const [filterRequest, setFilterRequest] = useState<{ filters: UserFilters; revision: number }>({
    filters: {},
    revision: 0,
  });
  const { filters } = filterRequest;
  const [searchText, setSearchText] = useState("");
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [loadError, setLoadError] = useState<string>();

  const applyFilters = (next: SetStateAction<UserFilters>) => {
    tableRequestIdRef.current += 1;
    resetTableToFirstPage(actionRef);
    setFilterRequest(({ filters, revision }) => ({
      filters: typeof next === "function" ? next(filters) : next,
      revision: revision + 1,
    }));
  };
  const hasFilters = Boolean(filters.user || filters.status !== undefined || filters.userType);

  const columns: ProColumns<UserVo>[] = [
    {
      title: "用户",
      dataIndex: "name",
      width: screens.sm ? 260 : undefined,
      search: false,
      render: (_, row) => (
        <div className={styles.identity}>
          <span className={styles.name} title={row.name || row.username}>
            {row.name || row.username}
          </span>
          <span className={styles.secondary} title={row.username}>
            {row.username}
          </span>
          <span className={styles["mobile-summary"]}>
            {row.userType} · {row.mobile || "未填写手机号"}
          </span>
        </div>
      ),
    },
    { title: "手机号", dataIndex: "mobile", width: 160, search: false, responsive: ["sm"] },
    {
      title: "类型",
      dataIndex: "userType",
      width: 100,
      responsive: ["md"],
      valueType: "select",
      valueEnum: Object.fromEntries(getUserTypeOptions().map((o) => [o.value, { text: o.label }])),
    },
    {
      title: "状态",
      dataIndex: "status",
      width: 80,
      valueType: "select",
      valueEnum: Object.fromEntries(getUserStatusOptions().map((o) => [o.value, { text: o.label }])),
      render: (_, row) => <StatusTag domain="user" status={row.status} />,
    },
    {
      title: "创建时间",
      dataIndex: "createTime",
      width: 170,
      responsive: ["lg"],
      search: false,
      render: (_, row) => new Date(row.createTime).toLocaleString(),
    },
    {
      title: "操作",
      fixed: "right",
      valueType: "option",
      width: 64,
      render: (_, row) => (
        <Button
          key="view"
          type="link"
          size="small"
          style={{ paddingInline: 0 }}
          onClick={() => setDrawerUsername(row.username)}
        >
          查看
        </Button>
      ),
    },
  ];

  const filterControls = (
    <div className={styles.filters}>
      <Input.Search
        className={styles.search}
        aria-label="搜索用户"
        placeholder="搜索姓名或工号"
        allowClear
        value={searchText}
        onChange={(event) => setSearchText(event.target.value)}
        onSearch={(user) => applyFilters((current) => ({ ...current, user: user.trim() || undefined }))}
      />
      <Button
        className={styles["filter-toggle"]}
        icon={<FilterOutlined aria-hidden />}
        aria-expanded={filtersExpanded}
        aria-controls="user-filters"
        onClick={() => setFiltersExpanded((value) => !value)}
      >
        筛选{filters.status !== undefined || filters.userType ? " · 已选" : ""}
      </Button>
      <div id="user-filters" className={`${styles["filter-fields"]} ${filtersExpanded ? styles.expanded : ""}`}>
        <Select<UserType>
          aria-label="用户类型"
          placeholder="全部类型"
          allowClear
          value={filters.userType}
          options={getUserTypeOptions()}
          onChange={(userType) => applyFilters((current) => ({ ...current, userType }))}
        />
        <Select<UserStatus>
          aria-label="用户状态"
          placeholder="全部状态"
          allowClear
          value={filters.status}
          options={getUserStatusOptions()}
          onChange={(status) => applyFilters((current) => ({ ...current, status }))}
        />
      </div>
      {hasFilters && (
        <Button
          type="text"
          onClick={() => {
            setSearchText("");
            applyFilters({});
          }}
        >
          清除筛选
        </Button>
      )}
    </div>
  );

  return (
    <PageContainer title={false} breadcrumbRender={false} className={styles.page}>
      <section className={styles.surface} aria-label="用户列表">
        {loadError && (
          <Alert
            type="error"
            showIcon
            title="用户列表加载失败"
            description={loadError}
            action={<Button onClick={() => actionRef.current?.reload()}>重试</Button>}
          />
        )}
        <ProTable<UserVo, typeof filterRequest>
          defaultSize="small"
          actionRef={actionRef}
          rowKey="username"
          columns={columns}
          search={false}
          options={screens.sm ? undefined : { density: false, setting: false }}
          params={filterRequest}
          headerTitle={filterControls}
          toolBarRender={() =>
            access.canCreateUser
              ? [
                  <Button key="definitions" onClick={() => setDefinitionsOpen(true)}>
                    自定义属性
                  </Button>,
                  <Button
                    key="create"
                    type="primary"
                    icon={<PlusOutlined aria-hidden />}
                    onClick={() => setCreateFormOpen(true)}
                  >
                    新建用户
                  </Button>,
                ]
              : []
          }
          columnsState={{ defaultValue: { createTime: { show: false } } }}
          pagination={{ defaultPageSize: 20, hideOnSinglePage: true, showSizeChanger: true }}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={loadError ? "暂时无法显示用户" : hasFilters ? "没有符合筛选条件的用户" : "暂无用户"}
              />
            ),
          }}
          request={async ({ current = 1, pageSize = 20, filters: { user: text, status, userType } }) => {
            const requestId = ++tableRequestIdRef.current;
            const isLatestRequest = () => {
              const page = actionRef.current?.pageInfo;
              return requestId === tableRequestIdRef.current && page?.current === current && page.pageSize === pageSize;
            };
            try {
              const data = await searchUsers({
                pageNum: current,
                pageSize,
                conditions: {
                  fuzzyConditions: text ? { text } : {},
                  exactConditions: {
                    statuses: status !== undefined ? [status] : undefined,
                    userTypes: userType ? [userType] : undefined,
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
        />
      </section>

      {access.canCreateUser && (
        <CustomAttributeDefinitionsDrawer
          entityType="user"
          open={definitionsOpen}
          onClose={() => setDefinitionsOpen(false)}
        />
      )}

      <UserFormModal
        open={createFormOpen && access.canCreateUser}
        onOpenChange={setCreateFormOpen}
        onSuccess={(username) => {
          if (username) setDrawerUsername(username);
          setCreateFormOpen(false);
          actionRef.current?.reload();
        }}
      />

      <UserDetailDrawer
        open={drawerUsername !== null}
        username={drawerUsername}
        onClose={() => setDrawerUsername(null)}
        onChanged={() => actionRef.current?.reload()}
      />
    </PageContainer>
  );
}
