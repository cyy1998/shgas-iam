import { useAccess } from "@admin/app/access";
import AuthorizationActionButton from "@admin/components/AuthorizationActionButton";
import styles from "@admin/components/detail/DetailDrawer.module.less";
import DetailHeaderActions from "@admin/components/detail/DetailHeaderActions";
import StatusTag from "@admin/components/StatusTag";
import AuditLogTable from "@admin/features/audit/AuditLogTable";
import EmploymentLifecycleActions from "@admin/features/employment/EmploymentLifecycleActions";
import EmploymentPrimaryActions from "@admin/features/employment/EmploymentPrimaryActions";
import TransferModal from "@admin/features/employment/TransferModal";
import EmploymentResponsibilitySummary from "@admin/features/organization-responsibility/EmploymentResponsibilitySummary";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import {
  type EmploymentDetailVo,
  type EmploymentUpdateParams,
  getEmployment,
  updateEmployment,
} from "@admin/services/employment";
import { StopOutlined, SwapOutlined } from "@ant-design/icons";
import {
  Alert,
  Button,
  Descriptions,
  Drawer,
  Modal,
  message,
  Skeleton,
  Space,
  Tabs,
  Tag,
  Typography,
  theme,
} from "antd";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { useBlocker } from "react-router";
import EmploymentEditForm from "./EmploymentEditForm";

type Props = {
  open: boolean;
  employmentId: number | null;
  onClose: () => void;
  onChanged?: () => Promise<void> | void;
};

function formatOrgPath(detail: EmploymentDetailVo) {
  return (
    detail.organization?.fullOrgPath?.map((node) => node.orgName).join(" / ") || detail.organization.assignedOrg.orgName
  );
}

function formatCompany(detail: EmploymentDetailVo) {
  const companyNodes = detail.organization.companyNodes;
  const company = companyNodes[companyNodes.length - 1];
  return company ? `${company.orgName} (${company.orgCode})` : "—";
}

function formatUser(detail: EmploymentDetailVo) {
  return `${detail.user.name} (${detail.user.username})`;
}

function formatPosition(detail: EmploymentDetailVo) {
  return `${detail.position.posName} (${detail.position.posCode})`;
}

export default function EmploymentDetailDrawer({ open, employmentId, onClose, onChanged }: Props) {
  return (
    <EmploymentDetailDrawerContent
      key={open ? employmentId : "closed"}
      open={open}
      employmentId={employmentId}
      onClose={onClose}
      onChanged={onChanged}
    />
  );
}

function EmploymentDetailDrawerContent({ open, employmentId, onClose, onChanged }: Props) {
  const access = useAccess();
  const { token } = theme.useToken();
  const [detail, setDetail] = useState<EmploymentDetailVo | null>(null);
  const [loading, setLoading] = useState(open && employmentId !== null);
  const [loadError, setLoadError] = useState<{ title: string; description: string }>();
  const detailRequests = useRequestSequence();
  const mountedRef = useRef(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const discardConfirmationOpen = useRef(false);
  const [activeTab, setActiveTab] = useState("details");
  const [transferOpen, setTransferOpen] = useState(false);
  const canEditPeriod = detail?.allowedActions.editPeriod.allowed ?? false;
  const canEditDescription = detail?.allowedActions.editDescription.allowed ?? false;

  const confirmDiscard = useCallback(
    (onDiscard: () => void, onCancel?: () => void) => {
      if (saving || discardConfirmationOpen.current) {
        onCancel?.();
        return;
      }
      if (!dirty) {
        onDiscard();
        return;
      }
      discardConfirmationOpen.current = true;
      Modal.confirm({
        title: "放弃未保存的修改？",
        content: "任职信息的修改尚未保存，离开后将丢失。",
        okText: "放弃修改",
        cancelText: "继续编辑",
        okType: "danger",
        onOk: () => {
          discardConfirmationOpen.current = false;
          onDiscard();
          setDirty(false);
        },
        onCancel: () => {
          discardConfirmationOpen.current = false;
          onCancel?.();
        },
      });
    },
    [dirty, saving],
  );

  useEffect(() => {
    if (!open || (!dirty && !saving)) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [open, dirty, saving]);

  const blocker = useBlocker(open && (dirty || saving));
  const onBlockedNavigation = useEffectEvent((proceed: () => void, reset: () => void) => {
    confirmDiscard(proceed, reset);
  });
  useEffect(() => {
    if (blocker.state === "blocked") onBlockedNavigation(blocker.proceed, blocker.reset);
  }, [blocker]);

  const loadDetail = useCallback(
    async (errorTitle = "雇佣详情加载失败") => {
      if (!open || employmentId === null || !mountedRef.current) return;
      const request = detailRequests.start();
      setLoading(true);
      try {
        const nextDetail = await getEmployment(employmentId);
        if (!request.isCurrent()) return;
        setDetail(nextDetail);
        setLoadError(undefined);
        if (!nextDetail.allowedActions.editPeriod.allowed && !nextDetail.allowedActions.editDescription.allowed) {
          setEditing(false);
          setDirty(false);
        }
      } catch (error) {
        if (request.isCurrent()) {
          setLoadError({ title: errorTitle, description: error instanceof Error ? error.message : "请稍后重试" });
        }
      } finally {
        if (request.isCurrent()) setLoading(false);
      }
    },
    [detailRequests, employmentId, open],
  );

  useEffect(() => {
    mountedRef.current = true;
    void loadDetail();
    return () => {
      mountedRef.current = false;
      detailRequests.invalidate();
    };
  }, [detailRequests, loadDetail]);

  const refresh = async (errorTitle = "操作已完成，但详情刷新失败") => {
    await loadDetail(errorTitle);
    try {
      await onChanged?.();
    } catch {
      message.warning("操作已完成，但列表刷新失败");
    }
  };

  const saveEdit = async (data: EmploymentUpdateParams) => {
    if (!detail || !editing || saving) return;
    if ((data.startTime !== undefined || data.endTime !== undefined) && !canEditPeriod) return;
    if (data.description !== undefined && !canEditDescription) return;
    setSaving(true);
    try {
      try {
        const outcome = await updateEmployment(detail.id, data);
        if (outcome.changed) message.success("任职已更新");
        else message.info("无需修改");
      } catch (error) {
        message.error(error instanceof Error ? error.message : "操作失败");
        return;
      }
      setEditing(false);
      setDirty(false);
      await refresh("任职已保存，但详情刷新失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      size={840}
      open={open}
      onClose={() => confirmDiscard(onClose)}
      closable={!saving}
      keyboard={!saving}
      mask={{ closable: !saving }}
      destroyOnHidden
      classNames={{ header: styles["drawer-header"], extra: styles["drawer-actions"] }}
      styles={{
        header: { padding: "14px 20px" },
        body: { padding: "16px 20px", background: token.colorBgLayout },
      }}
      title={
        detail ? (
          <Space size={6} wrap>
            <span>{detail.user.name}</span>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {detail.user.username}
            </Typography.Text>
            {detail.isPrimary ? <Tag>主岗</Tag> : null}
            <StatusTag domain="employment" status={detail.status} />
          </Space>
        ) : (
          "雇佣详情"
        )
      }
      extra={
        detail &&
        !editing &&
        !saving && (
          <DetailHeaderActions>
            <Space size={8}>
              <AuthorizationActionButton
                decision={detail.allowedActions.transfer}
                onClick={() => setTransferOpen(true)}
                icon={<SwapOutlined aria-hidden />}
              >
                转岗
              </AuthorizationActionButton>
              <EmploymentPrimaryActions
                decision={detail.isPrimary ? detail.allowedActions.clearPrimary : detail.allowedActions.setPrimary}
                employment={detail}
                onSuccess={refresh}
              />
            </Space>
            <div className={styles["header-danger-actions"]} style={{ borderColor: token.colorBorderSecondary }}>
              <EmploymentLifecycleActions
                decisions={detail.allowedActions}
                employment={detail}
                onSuccess={refresh}
                endButtonProps={{
                  color: "danger",
                  variant: "filled",
                  icon: <StopOutlined aria-hidden />,
                  style: detail.allowedActions.end.allowed
                    ? {
                        borderColor: token.colorErrorBorder,
                        color: token.colorErrorTextActive,
                        fontWeight: 500,
                      }
                    : undefined,
                }}
              />
            </div>
          </DetailHeaderActions>
        )
      }
    >
      {loading && !detail ? <Skeleton active /> : null}
      {loadError && (
        <Alert
          type={detail ? "warning" : "error"}
          showIcon
          title={loadError.title}
          description={loadError.description}
          action={
            <Button loading={loading} onClick={() => loadDetail(loadError.title)}>
              重试
            </Button>
          }
        />
      )}
      {detail && (
        <>
          <Tabs
            activeKey={activeTab}
            onChange={(key) => {
              if (!saving) setActiveTab(key);
            }}
            items={[
              {
                key: "details",
                label: "任职信息",
                children: (
                  <div className={styles.content}>
                    <section
                      aria-label="基本信息"
                      className={`${styles.section} ${styles["basic-section"]}`}
                      style={{ background: token.colorBgContainer, borderColor: token.colorBorderSecondary }}
                    >
                      <div className={styles["section-header"]}>
                        <Typography.Title level={5} className={styles["section-title"]}>
                          基本信息
                        </Typography.Title>
                        {!editing && !saving && (
                          <AuthorizationActionButton
                            decision={
                              canEditPeriod ? detail.allowedActions.editPeriod : detail.allowedActions.editDescription
                            }
                            onClick={() => setEditing(true)}
                            type="link"
                            size="small"
                          >
                            编辑
                          </AuthorizationActionButton>
                        )}
                      </div>
                      <Descriptions
                        className={styles.descriptions}
                        size="small"
                        column={{ xs: 1, sm: 2 }}
                        styles={{
                          label: { fontSize: 13 },
                          content: { fontSize: 14, lineHeight: "24px", overflowWrap: "anywhere" },
                        }}
                        items={[
                          { key: "user", label: "用户", style: { width: "50%" }, children: formatUser(detail) },
                          { key: "company", label: "公司", style: { width: "50%" }, children: formatCompany(detail) },
                          { key: "organization", label: "组织路径", span: "filled", children: formatOrgPath(detail) },
                          { key: "position", label: "岗位", children: formatPosition(detail) },
                          { key: "primary", label: "主岗", children: detail.isPrimary ? "是" : "否" },
                          ...(!editing || !canEditPeriod
                            ? [
                                { key: "start", label: "开始日", children: detail.startTime ?? "—" },
                                { key: "end", label: "截止日", children: detail.endTime ?? "—" },
                              ]
                            : []),
                          ...(!editing || !canEditDescription
                            ? [
                                {
                                  key: "description",
                                  label: "备注",
                                  span: "filled" as const,
                                  children: <span className={styles.description}>{detail.description || "—"}</span>,
                                },
                              ]
                            : []),
                        ]}
                      />
                      {editing && (
                        <EmploymentEditForm
                          employment={detail}
                          canEditPeriod={canEditPeriod}
                          canEditDescription={canEditDescription}
                          saving={saving}
                          onSave={saveEdit}
                          onCancel={() => confirmDiscard(() => setEditing(false))}
                          onDirtyChange={setDirty}
                        />
                      )}
                      <div className={styles["role-row"]}>
                        <Typography.Text type="secondary" className={styles["field-label"]}>
                          角色（{detail.roles.length}）
                        </Typography.Text>
                        <div className={styles["role-list"]}>
                          {detail.roles.length === 0 ? (
                            <Typography.Text type="secondary">—</Typography.Text>
                          ) : (
                            detail.roles.map((role) => (
                              <Tag key={role} className={styles["role-tag"]}>
                                {detail.roleNames[role] || "未命名角色"}
                              </Tag>
                            ))
                          )}
                        </div>
                      </div>
                      <Space
                        className={styles.metadata}
                        size={[20, 4]}
                        wrap
                        style={{ borderColor: token.colorBorderSecondary }}
                      >
                        <Typography.Text type="secondary">
                          创建于 {new Date(detail.createTime).toLocaleString()}
                        </Typography.Text>
                        <Typography.Text type="secondary">
                          更新于 {new Date(detail.updateTime).toLocaleString()}
                        </Typography.Text>
                      </Space>
                    </section>
                    {access.canAccessOrganizationResponsibility && (
                      <section
                        aria-label="组织责任"
                        className={styles.section}
                        inert={saving}
                        style={{ background: token.colorBgContainer, borderColor: token.colorBorderSecondary }}
                      >
                        <div className={styles["section-header"]}>
                          <Typography.Title level={5} className={styles["section-title"]}>
                            组织责任
                          </Typography.Title>
                        </div>
                        <EmploymentResponsibilitySummary key={detail.status} employmentId={detail.id} />
                      </section>
                    )}
                  </div>
                ),
              },
              ...(access.canAccessAudit
                ? [
                    {
                      key: "logs",
                      label: "操作日志",
                      disabled: saving,
                      children: (
                        <section
                          aria-label="操作日志"
                          className={styles.section}
                          style={{ background: token.colorBgContainer, borderColor: token.colorBorderSecondary }}
                        >
                          <AuditLogTable
                            fixedConditions={{ targetType: "employment", targetId: detail.id }}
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
          <TransferModal
            open={transferOpen}
            employment={detail}
            onOpenChange={setTransferOpen}
            onSuccess={async () => {
              setTransferOpen(false);
              await refresh();
            }}
          />
        </>
      )}
    </Drawer>
  );
}
