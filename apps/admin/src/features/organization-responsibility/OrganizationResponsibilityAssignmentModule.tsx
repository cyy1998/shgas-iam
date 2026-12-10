import { useAccess } from "@admin/app/access";
import styles from "@admin/components/detail/DetailDrawer.module.less";
import DetailHeaderActions from "@admin/components/detail/DetailHeaderActions";
import AuditLogTable from "@admin/features/audit/AuditLogTable";
import OrganizationTreeSelector from "@admin/features/organization-selector/OrganizationTreeSelector";
import {
  endOrganizationResponsibilityAssignment,
  getOrganizationResponsibilityAssignment,
  isOrganizationResponsibilityAccessLostError,
  type OrganizationResponsibilityAssignmentLifecycle,
  type OrganizationResponsibilityAssignmentView,
  pauseOrganizationResponsibilityAssignment,
  resumeOrganizationResponsibilityAssignment,
  searchOrganizationResponsibilityAssignments,
} from "@admin/services/organization-responsibility";
import { CloseOutlined, PlusOutlined } from "@ant-design/icons";
import { type ProColumns, ProTable } from "@ant-design/pro-components";
import { OrganizationResponsibilityAssignmentStatus, OrganizationStatus } from "@iam/contracts-core";
import {
  ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS,
  type OrganizationResponsibilityAssignmentLifecycleCommand as OrganizationResponsibilityAssignmentLifecycleCommandType,
} from "@iam/contracts-directory";
import {
  Alert,
  Button,
  Descriptions,
  type DescriptionsProps,
  Drawer,
  Input,
  message,
  Select,
  Space,
  Tabs,
  Tag,
  Typography,
  theme,
} from "antd";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import OrganizationResponsibilityAssignmentFormModal from "./internal/OrganizationResponsibilityAssignmentFormModal";
import OrganizationResponsibilityAssignmentLifecycleActions from "./internal/OrganizationResponsibilityAssignmentLifecycleActions";
import toolbarStyles from "./internal/OrganizationResponsibilityAssignmentToolbar.module.less";
import {
  formatOrganizationResponsibilityStatus,
  formatOrganizationResponsibilityType,
} from "./internal/organizationResponsibilityPresentation";
import { useOrganizationResponsibilityTypes } from "./useOrganizationResponsibilityTypes";

const PAGE_SIZE = 20;

const lifecycleCommandHandlers = {
  [ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.Pause]: {
    mutate: pauseOrganizationResponsibilityAssignment,
    successMessage: "责任任命已暂停",
  },
  [ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.Resume]: {
    mutate: resumeOrganizationResponsibilityAssignment,
    successMessage: "责任任命已恢复",
  },
  [ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.End]: {
    mutate: endOrganizationResponsibilityAssignment,
    successMessage: "责任任命已结束",
  },
} satisfies Record<
  OrganizationResponsibilityAssignmentLifecycleCommandType,
  {
    mutate: (input: { id: number }) => Promise<unknown>;
    successMessage: string;
  }
>;

export type OrganizationResponsibilityAssignmentState = {
  targetOrganizationCode?: string;
  employmentId?: number;
  userText?: string;
  typeCode?: string;
  lifecycle: OrganizationResponsibilityAssignmentLifecycle;
  assignmentId: number | null;
  pageNum?: number;
  pageSize?: number;
};

type Host =
  | {
      kind: "organization";
      targetOrganizationCode: string;
    }
  | {
      kind: "global";
      state: OrganizationResponsibilityAssignmentState;
      onStateChange: (state: OrganizationResponsibilityAssignmentState) => void;
    };

type AssignmentFilterValues = {
  targetOrganizationCode?: string;
  employmentId?: number;
  userText?: string;
  typeCode?: string;
  lifecycle?: OrganizationResponsibilityAssignmentLifecycle;
};

type AssignmentFilters = AssignmentFilterValues & { lifecycle: OrganizationResponsibilityAssignmentLifecycle };
type AssignmentListState = Omit<OrganizationResponsibilityAssignmentState, "assignmentId">;

function formatReference(label: string, isDelete: boolean) {
  return isDelete ? `${label}（已删除）` : label;
}

function formatOrganizationPath(path: OrganizationResponsibilityAssignmentView["targetOrganization"]["fullPath"]) {
  return path.map((organization) => formatReference(organization.orgName, organization.isDelete)).join(" / ");
}

function formatTime(value: string | Date) {
  return new Date(value instanceof Date ? value.getTime() : value).toLocaleString();
}

function assignmentColumns(onOpenDetail: (id: number) => void): ProColumns<OrganizationResponsibilityAssignmentView>[] {
  return [
    {
      title: "责任类型",
      key: "type",
      render: (_, row) => formatOrganizationResponsibilityType(row.type),
    },
    {
      title: "状态",
      dataIndex: "status",
      search: false,
      render: (_, row) => (
        <Tag
          color={
            row.status === OrganizationResponsibilityAssignmentStatus.Enable
              ? "green"
              : row.status === OrganizationResponsibilityAssignmentStatus.Pause
                ? "gold"
                : "default"
          }
        >
          {formatOrganizationResponsibilityStatus(row.status)}
        </Tag>
      ),
    },
    {
      title: "用户",
      dataIndex: "userText",
      fieldProps: { placeholder: "输入姓名或账号", maxLength: 128 },
      render: (_, row) =>
        formatReference(`${row.holder.user.name}（${row.holder.user.username}）`, row.holder.user.isDelete),
    },
    {
      title: "任职组织路径",
      search: false,
      render: (_, row) => formatOrganizationPath(row.holder.organization.fullPath),
    },
    {
      title: "目标组织路径",
      search: false,
      render: (_, row) => formatOrganizationPath(row.targetOrganization.fullPath),
    },
    {
      title: "岗位",
      search: false,
      render: (_, row) =>
        formatReference(
          `${row.holder.position.posName}（${row.holder.position.posCode}）`,
          row.holder.position.isDelete,
        ),
    },
    {
      title: "操作",
      key: "actions",
      valueType: "option",
      fixed: "right",
      width: 88,
      render: (_, row) => (
        <Button type="link" onClick={() => onOpenDetail(row.id)}>
          详情
        </Button>
      ),
    },
  ];
}

function assignmentDetailItems(detail: OrganizationResponsibilityAssignmentView): DescriptionsProps["items"] {
  return [
    {
      key: "type",
      label: "责任类型",
      style: { width: "50%" },
      children: formatOrganizationResponsibilityType(detail.type, { includeCode: false }),
    },
    {
      key: "target",
      label: "目标组织",
      style: { width: "50%" },
      children: formatReference(
        `${detail.targetOrganization.orgName}（${detail.targetOrganization.orgCode}）`,
        detail.targetOrganization.isDelete,
      ),
    },
    {
      key: "target-path",
      label: "目标组织路径",
      span: "filled",
      children: formatOrganizationPath(detail.targetOrganization.fullPath),
    },
    {
      key: "start-time",
      label: "生效时间",
      children: formatTime(detail.startTime),
    },
    {
      key: "end-time",
      label: "结束时间",
      children: detail.endTime === null ? "—" : formatTime(detail.endTime),
    },
  ];
}

function holderItems(detail: OrganizationResponsibilityAssignmentView): DescriptionsProps["items"] {
  return [
    {
      key: "user",
      label: "持有人",
      style: { width: "50%" },
      children: formatReference(
        `${detail.holder.user.name}（${detail.holder.user.username}）`,
        detail.holder.user.isDelete,
      ),
    },
    {
      key: "position",
      label: "岗位",
      style: { width: "50%" },
      children: formatReference(
        `${detail.holder.position.posName}（${detail.holder.position.posCode}）`,
        detail.holder.position.isDelete,
      ),
    },
    {
      key: "org-path",
      label: "任职组织路径",
      span: "filled",
      children: formatOrganizationPath(detail.holder.organization.fullPath),
    },
  ];
}

function assignmentMatchesFilters(assignment: OrganizationResponsibilityAssignmentView, filters: AssignmentFilters) {
  if (filters.targetOrganizationCode && assignment.targetOrganization.orgCode !== filters.targetOrganizationCode) {
    return false;
  }
  if (filters.employmentId && assignment.holder.employmentId !== filters.employmentId) {
    return false;
  }
  if (filters.typeCode && assignment.type.code !== filters.typeCode) return false;
  if (filters.userText) {
    const keyword = filters.userText.toLowerCase();
    if (
      !assignment.holder.user.name.toLowerCase().includes(keyword) &&
      !assignment.holder.user.username.toLowerCase().includes(keyword)
    )
      return false;
  }
  if (filters.lifecycle === "all") return true;
  const isOpen =
    assignment.status === OrganizationResponsibilityAssignmentStatus.Enable ||
    assignment.status === OrganizationResponsibilityAssignmentStatus.Pause;
  return filters.lifecycle === "open" ? isOpen : !isOpen;
}

export default function OrganizationResponsibilityAssignmentModule({ host }: { host: Host }) {
  const access = useAccess();
  const { types, loading: typesLoading, error: typesError, reload: reloadTypes } = useOrganizationResponsibilityTypes();
  const { token } = theme.useToken();
  const fixedTarget = host.kind === "organization" ? host.targetOrganizationCode : undefined;
  const [localListState, setLocalListState] = useState<AssignmentListState>({
    targetOrganizationCode: fixedTarget,
    lifecycle: "open",
  });
  const listState = host.kind === "global" ? host.state : localListState;
  const {
    targetOrganizationCode,
    employmentId,
    userText,
    typeCode,
    lifecycle,
    pageNum: requestedPage = 1,
    pageSize: requestedPageSize = PAGE_SIZE,
  } = listState;
  const externalAssignmentId = host.kind === "global" ? host.state.assignmentId : undefined;
  const filters = useMemo(
    () => ({ targetOrganizationCode, employmentId, userText, typeCode, lifecycle }),
    [targetOrganizationCode, employmentId, userText, typeCode, lifecycle],
  );
  const filtersRef = useRef<AssignmentFilters | null>(null);
  const [searchText, setSearchText] = useState(userText ?? "");
  const [items, setItems] = useState<OrganizationResponsibilityAssignmentView[]>([]);
  const [pagination, setPagination] = useState({
    current: requestedPage,
    pageSize: requestedPageSize,
    total: 0,
  });
  const paginationRef = useRef(pagination);
  const [loading, setLoading] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [activeDetailId, setActiveDetailId] = useState<number | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detail, setDetail] = useState<OrganizationResponsibilityAssignmentView | null>(null);
  const [lifecycleLoading, setLifecycleLoading] = useState(false);
  const [auditRevision, setAuditRevision] = useState(0);
  const listRequestIdRef = useRef(0);
  const detailRequestIdRef = useRef(0);
  const activeDetailIdRef = useRef<number | null>(null);
  const lifecycleInFlightRef = useRef(false);

  const loadPage = useCallback(
    async (
      pageNum = paginationRef.current.current,
      pageSize = paginationRef.current.pageSize,
      options: { preserveOnError?: boolean } = {},
    ) => {
      const filters = filtersRef.current;
      if (!filters) return;
      const requestId = ++listRequestIdRef.current;
      setLoading(true);
      try {
        const query = {
          ...(filters.targetOrganizationCode
            ? {
                targetOrganizationCode: filters.targetOrganizationCode,
              }
            : {}),
          ...(filters.employmentId ? { employmentId: filters.employmentId } : {}),
          ...(filters.userText ? { userText: filters.userText } : {}),
          ...(filters.typeCode ? { typeCode: filters.typeCode } : {}),
          lifecycle: filters.lifecycle,
          pageSize,
        };
        let page = await searchOrganizationResponsibilityAssignments({
          ...query,
          pageNum,
        });
        if (requestId !== listRequestIdRef.current) return;
        const lastPage = Math.max(1, Math.ceil((page.total ?? 0) / pageSize));
        if (pageNum > lastPage) {
          pageNum = lastPage;
          page = await searchOrganizationResponsibilityAssignments({
            ...query,
            pageNum,
          });
        }
        if (requestId !== listRequestIdRef.current) return;
        setItems(page.items);
        paginationRef.current = {
          current: pageNum,
          pageSize,
          total: page.total ?? 0,
        };
        setPagination(paginationRef.current);
      } catch (error) {
        if (requestId !== listRequestIdRef.current) return;
        if (!options.preserveOnError) {
          setItems([]);
          paginationRef.current = { current: pageNum, pageSize, total: 0 };
          setPagination(paginationRef.current);
        }
        message.error(error instanceof Error ? error.message : "加载责任任命失败");
      } finally {
        if (requestId === listRequestIdRef.current) setLoading(false);
      }
    },
    [],
  );

  const loadDetail = useCallback(
    async (
      id: number,
      options: {
        allowOutOfScope?: boolean;
        preserveCurrent?: boolean;
      } = {},
    ) => {
      const requestId = ++detailRequestIdRef.current;
      activeDetailIdRef.current = id;
      setActiveDetailId(id);
      if (!options.preserveCurrent) setDetail(null);
      setDetailError(null);
      setDetailLoading(true);
      try {
        const nextDetail = await getOrganizationResponsibilityAssignment({
          ...(fixedTarget ? { orgCode: fixedTarget } : {}),
          id,
        });
        if (requestId !== detailRequestIdRef.current) return;
        if (!options.allowOutOfScope && !assignmentMatchesFilters(nextDetail, filters)) {
          throw new Error("任命不属于当前链接筛选范围");
        }
        setDetail(nextDetail);
      } catch (error) {
        if (requestId !== detailRequestIdRef.current) return;
        const accessLost = isOrganizationResponsibilityAccessLostError(error);
        if (!options.preserveCurrent || accessLost) setDetail(null);
        const errorMessage = error instanceof Error ? error.message : "加载责任任命详情失败";
        setDetailError(errorMessage);
        message.error(errorMessage);
      } finally {
        if (requestId === detailRequestIdRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [filters, fixedTarget],
  );

  useEffect(
    () => () => {
      filtersRef.current = null;
      activeDetailIdRef.current = null;
      listRequestIdRef.current += 1;
      detailRequestIdRef.current += 1;
    },
    [],
  );

  useEffect(() => setSearchText(userText ?? ""), [userText]);

  useEffect(() => {
    const filtersChanged = filtersRef.current !== filters;
    filtersRef.current = filters;
    const previous = paginationRef.current;
    if (!filtersChanged && previous.current === requestedPage && previous.pageSize === requestedPageSize) return;
    paginationRef.current = { ...previous, current: requestedPage, pageSize: requestedPageSize };
    setPagination(paginationRef.current);
    void loadPage(requestedPage, requestedPageSize, { preserveOnError: !filtersChanged });
  }, [filters, loadPage, requestedPage, requestedPageSize]);

  const clearDetail = useCallback(() => {
    activeDetailIdRef.current = null;
    detailRequestIdRef.current += 1;
    setActiveDetailId(null);
    setDetailLoading(false);
    setDetail(null);
    setDetailError(null);
  }, []);

  useEffect(() => {
    if (externalAssignmentId === undefined) return;
    if (externalAssignmentId === null) clearDetail();
    else void loadDetail(externalAssignmentId);
  }, [clearDetail, externalAssignmentId, loadDetail]);

  const updateList = (nextState: AssignmentListState, assignmentId: number | null = null) => {
    if (host.kind === "global") host.onStateChange({ ...nextState, assignmentId });
    else setLocalListState(nextState);
  };

  const changePage = (current: number, pageSize: number) => {
    const pageNum = pageSize === paginationRef.current.pageSize ? current : 1;
    if (pageNum === requestedPage && pageSize === requestedPageSize) {
      void loadPage(pageNum, pageSize, { preserveOnError: true });
      return;
    }
    updateList({ ...filters, pageNum, pageSize }, activeDetailIdRef.current);
  };

  const applyFilters = (values: AssignmentFilterValues) => {
    clearDetail();
    updateList({
      ...(fixedTarget
        ? { targetOrganizationCode: fixedTarget }
        : values.targetOrganizationCode
          ? { targetOrganizationCode: values.targetOrganizationCode }
          : {}),
      ...(values.employmentId ? { employmentId: values.employmentId } : {}),
      ...(values.typeCode ? { typeCode: values.typeCode } : {}),
      ...(values.userText?.trim() ? { userText: values.userText.trim() } : {}),
      lifecycle: values.lifecycle ?? "open",
      pageNum: 1,
      pageSize: paginationRef.current.pageSize,
    });
  };

  const updateFilters = (values: AssignmentFilterValues) => applyFilters({ ...filters, ...values });

  const resetFilters = () => {
    setSearchText("");
    applyFilters({ lifecycle: "open" });
  };

  const openDetail = (id: number) => {
    if (host.kind === "global") {
      host.onStateChange({
        ...filters,
        assignmentId: id,
        pageNum: paginationRef.current.current,
        pageSize: paginationRef.current.pageSize,
      });
      return;
    }
    void loadDetail(id);
  };

  const closeDetail = () => {
    clearDetail();
    if (host.kind === "global") {
      const { current, pageSize } = paginationRef.current;
      host.onStateChange({ ...filters, assignmentId: null, pageNum: current, pageSize });
    }
  };

  const runLifecycleCommand = async (command: OrganizationResponsibilityAssignmentLifecycleCommandType) => {
    if (detail === null || detail.id !== activeDetailIdRef.current || lifecycleInFlightRef.current) return;
    const assignmentId = detail.id;
    const handler = lifecycleCommandHandlers[command];
    lifecycleInFlightRef.current = true;
    setLifecycleLoading(true);
    try {
      const outcome = await handler.mutate({ id: assignmentId });
      if (outcome.changed) message.success(handler.successMessage);
      else message.info("无需修改");
      setAuditRevision((current) => current + 1);
    } catch (error) {
      message.error(error instanceof Error ? error.message : "责任任命操作失败");
    } finally {
      await Promise.all([
        loadPage(undefined, undefined, { preserveOnError: true }),
        activeDetailIdRef.current === assignmentId
          ? loadDetail(assignmentId, { allowOutOfScope: true, preserveCurrent: true })
          : undefined,
      ]);
      lifecycleInFlightRef.current = false;
      setLifecycleLoading(false);
    }
  };

  return (
    <>
      <ProTable<OrganizationResponsibilityAssignmentView, AssignmentFilterValues>
        className="iam-admin-list"
        defaultSize="small"
        rowKey="id"
        loading={loading}
        columns={assignmentColumns(openDetail)}
        dataSource={items}
        headerTitle={
          <div className={toolbarStyles.toolbar}>
            <div className="iam-admin-filters">
              <Input.Search
                className={toolbarStyles.search}
                aria-label="搜索责任用户"
                placeholder="搜索姓名或账号"
                maxLength={128}
                allowClear
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
                onSearch={(userText) => updateFilters({ userText })}
              />
              {!fixedTarget && (
                <fieldset className={toolbarStyles.organization} aria-label="目标组织">
                  <OrganizationTreeSelector
                    visibleStatuses={[OrganizationStatus.Enable, OrganizationStatus.Pause, OrganizationStatus.Disable]}
                    selectableStatuses={[
                      OrganizationStatus.Enable,
                      OrganizationStatus.Pause,
                      OrganizationStatus.Disable,
                    ]}
                    placeholder="全部目标组织"
                    value={filters.targetOrganizationCode}
                    onChange={(targetOrganizationCode) => updateFilters({ targetOrganizationCode })}
                  />
                </fieldset>
              )}
              <Select
                className={toolbarStyles.type}
                aria-label="责任类型"
                placeholder="全部责任类型"
                allowClear
                value={filters.typeCode}
                loading={typesLoading}
                options={types.map((type) => ({
                  value: type.code,
                  label: type.enabled ? type.name : `${type.name}（已停用）`,
                }))}
                onChange={(typeCode) => updateFilters({ typeCode })}
              />
              {typesError && (
                <Button type="link" onClick={() => void reloadTypes()}>
                  责任类型加载失败，重试
                </Button>
              )}
              <Select
                className={toolbarStyles.lifecycle}
                aria-label="生命周期"
                value={filters.lifecycle}
                options={[
                  { value: "open", label: "进行中" },
                  { value: "ended", label: "已结束" },
                  { value: "all", label: "全部生命周期" },
                ]}
                onChange={(lifecycle) => updateFilters({ lifecycle })}
              />
              {filters.employmentId && (
                <Tag
                  className={toolbarStyles["employment-scope"]}
                  closeIcon={<CloseOutlined aria-label="清除任职筛选" />}
                  styles={{ close: { padding: 4 } }}
                  onClose={() => updateFilters({ employmentId: undefined })}
                >
                  已限定任职
                </Tag>
              )}
              {(filters.userText ||
                (!fixedTarget && filters.targetOrganizationCode) ||
                filters.typeCode ||
                filters.employmentId ||
                filters.lifecycle !== "open") && (
                <Button type="text" onClick={resetFilters}>
                  清除筛选
                </Button>
              )}
            </div>
          </div>
        }
        search={false}
        options={{ reload: () => void loadPage(undefined, undefined, { preserveOnError: true }) }}
        scroll={{ x: 1200 }}
        pagination={{
          ...pagination,
          showSizeChanger: true,
          pageSizeOptions: [10, 20, 50, 100],
          onChange: changePage,
        }}
        toolBarRender={() =>
          access.canCreateOrganizationResponsibility
            ? [
                <Button
                  key="create"
                  type="primary"
                  icon={<PlusOutlined aria-hidden />}
                  onClick={() => setCreateOpen(true)}
                >
                  新建责任任命
                </Button>,
              ]
            : []
        }
        locale={{ emptyText: "无符合条件的责任任命" }}
      />

      {access.canCreateOrganizationResponsibility && (
        <OrganizationResponsibilityAssignmentFormModal
          open={createOpen}
          orgCode={fixedTarget}
          types={types}
          typesLoading={typesLoading}
          typesError={typesError}
          onRetryTypes={() => void reloadTypes()}
          onOpenChange={setCreateOpen}
          onFailure={async () => {
            await Promise.all([loadPage(undefined, undefined, { preserveOnError: true }), reloadTypes()]);
          }}
          onSuccess={() => void loadPage(1)}
        />
      )}

      <Drawer
        title={
          detail ? (
            <Space size={6} wrap>
              <span>{formatReference(detail.targetOrganization.orgName, detail.targetOrganization.isDelete)}</span>
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                {formatOrganizationResponsibilityType(detail.type, { includeCode: false })}
              </Typography.Text>
              <Tag
                color={
                  detail.status === OrganizationResponsibilityAssignmentStatus.Enable
                    ? "green"
                    : detail.status === OrganizationResponsibilityAssignmentStatus.Pause
                      ? "gold"
                      : "default"
                }
              >
                {formatOrganizationResponsibilityStatus(detail.status)}
              </Tag>
            </Space>
          ) : (
            "责任任命详情"
          )
        }
        open={activeDetailId !== null}
        loading={detailLoading && !detail}
        size={840}
        onClose={closeDetail}
        focusable={{ focusTriggerAfterClose: !createOpen }}
        classNames={{ header: styles["drawer-header"], extra: styles["drawer-actions"] }}
        styles={{ header: { padding: "14px 20px" }, body: { padding: "16px 20px", background: token.colorBgLayout } }}
        extra={
          detail &&
          !detailError && (
            <DetailHeaderActions>
              <OrganizationResponsibilityAssignmentLifecycleActions
                loading={lifecycleLoading || detailLoading}
                assignment={detail}
                onCommand={runLifecycleCommand}
              />
            </DetailHeaderActions>
          )
        }
      >
        {detailError && activeDetailId !== null && (
          <Alert
            type="error"
            showIcon
            title={detailError}
            action={
              <Button
                onClick={() =>
                  void loadDetail(activeDetailId, { allowOutOfScope: !!detail, preserveCurrent: !!detail })
                }
              >
                重试
              </Button>
            }
          />
        )}
        {detail && (
          <Tabs
            items={[
              {
                key: "detail",
                label: "任命详情",
                children: (
                  <div className={styles.content}>
                    {[
                      { title: "任命信息", items: assignmentDetailItems(detail) },
                      { title: "持有人与任职", items: holderItems(detail) },
                    ].map((section) => (
                      <section
                        key={section.title}
                        aria-label={section.title}
                        className={`${styles.section} ${styles["basic-section"]}`}
                        style={{ background: token.colorBgContainer, borderColor: token.colorBorderSecondary }}
                      >
                        <div className={styles["section-header"]}>
                          <Typography.Title level={5} className={styles["section-title"]}>
                            {section.title}
                          </Typography.Title>
                        </div>
                        <Descriptions
                          className={styles.descriptions}
                          size="middle"
                          column={{ xs: 1, sm: 2 }}
                          styles={{
                            label: { fontSize: 13 },
                            content: { fontSize: 14, lineHeight: "24px", overflowWrap: "anywhere" },
                          }}
                          items={section.items}
                        />
                      </section>
                    ))}
                  </div>
                ),
              },
              ...(access.canAccessAudit
                ? [
                    {
                      key: "audit",
                      label: "操作日志",
                      forceRender: true,
                      children: (
                        <section
                          aria-label="操作日志"
                          className={styles.section}
                          style={{ background: token.colorBgContainer, borderColor: token.colorBorderSecondary }}
                        >
                          <AuditLogTable
                            key={`${detail.id}:${auditRevision}`}
                            fixedConditions={{
                              targetType: "organization_responsibility_assignment",
                              targetId: detail.id,
                            }}
                            pageSize={10}
                            search={false}
                            size="small"
                          />
                        </section>
                      ),
                    },
                  ]
                : []),
            ]}
          />
        )}
      </Drawer>
    </>
  );
}
