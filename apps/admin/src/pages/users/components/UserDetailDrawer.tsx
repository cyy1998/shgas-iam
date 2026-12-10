import { useAccess } from "@admin/app/access";
import AuthorizationActionButton from "@admin/components/AuthorizationActionButton";
import AuthorizationActionDropdown from "@admin/components/AuthorizationActionDropdown";
import styles from "@admin/components/detail/DetailDrawer.module.less";
import DetailHeaderActions from "@admin/components/detail/DetailHeaderActions";
import StatusTag from "@admin/components/StatusTag";
import AuditLogTable from "@admin/features/audit/AuditLogTable";
import EmploymentFormModal from "@admin/features/employment/EmploymentFormModal";
import EmploymentLifecycleActions from "@admin/features/employment/EmploymentLifecycleActions";
import EmploymentPrimaryActions from "@admin/features/employment/EmploymentPrimaryActions";
import TransferModal from "@admin/features/employment/TransferModal";
import EmploymentResponsibilitySummary from "@admin/features/organization-responsibility/EmploymentResponsibilitySummary";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import { resignUser } from "@admin/services/employment";
import {
  deleteUser,
  getUser,
  type UserDetailVo,
  type UserWecomExternalBinding,
  unlinkUserWecom,
  unlinkUserWecomExternalBinding,
  updateUser,
  updateUserStatus,
} from "@admin/services/user";
import { DeleteOutlined, DownOutlined, EditOutlined, KeyOutlined, LogoutOutlined } from "@ant-design/icons";
import { EmploymentStatus, getUserStatusOptions, UserStatus } from "@iam/contracts-core";
import {
  Alert,
  Button,
  Checkbox,
  ConfigProvider,
  Drawer,
  Modal,
  message,
  Skeleton,
  Space,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  theme,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import type { CSSProperties } from "react";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { Link, useBlocker } from "react-router";
import { confirmResetPassword } from "./ResetPasswordModal";
import UserBasicInformation from "./UserBasicInformation";
import userStyles from "./UserDetail.module.less";

type EmploymentRow = UserDetailVo["employments"][number];

const employmentTableActionStyle: CSSProperties = {
  fontWeight: "inherit",
  fontSize: 13,
  paddingInline: 0,
  height: 24,
};

const formatEmploymentOrgPath = (row: EmploymentRow) =>
  row.organization?.fullOrgPath?.map((node) => node.orgName).join(" / ") || row.organization.assignedOrg.orgName || "—";

const formatEmploymentPosition = (row: EmploymentRow) => `${row.position.posName} (${row.position.posCode})`;

type Props = {
  open: boolean;
  username: string | null;
  onClose: () => void;
  onChanged: () => Promise<void> | void;
};

export default function UserDetailDrawer({ open, username, onClose, onChanged }: Props) {
  return (
    <UserDetailDrawerContent
      key={open ? username : "closed"}
      open={open}
      username={username}
      onClose={onClose}
      onChanged={onChanged}
    />
  );
}

function UserDetailDrawerContent({ open, username, onClose, onChanged }: Props) {
  const access = useAccess();
  const { token } = theme.useToken();
  const [detail, setDetail] = useState<UserDetailVo | null>(null);
  const [loading, setLoading] = useState(open && username !== null);
  const [loadError, setLoadError] = useState<{ title: string; description: string }>();
  const detailRequests = useRequestSequence();
  const mountedRef = useRef(false);
  const statusInFlight = useRef(false);
  const [changingStatus, setChangingStatus] = useState(false);
  const [employmentFormOpen, setEmploymentFormOpen] = useState(false);
  const [transferEmployment, setTransferEmployment] = useState<EmploymentRow | null>(null);
  const [showEndedEmployments, setShowEndedEmployments] = useState(false);
  const [activeTab, setActiveTab] = useState("details");
  const [editingProfile, setEditingProfile] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileDirty, setProfileDirty] = useState(false);
  const discardConfirmationOpen = useRef(false);
  const employments = detail?.employments ?? [];
  const visibleEmployments = employments.filter(
    (row) => showEndedEmployments || row.status !== EmploymentStatus.Disable,
  );

  const confirmDiscard = useCallback(
    (onDiscard: () => void, onCancel?: () => void) => {
      if (savingProfile || discardConfirmationOpen.current) {
        onCancel?.();
        return;
      }
      if (!profileDirty) {
        onDiscard();
        return;
      }
      discardConfirmationOpen.current = true;
      Modal.confirm({
        title: "放弃未保存的修改？",
        content: "用户资料的修改尚未保存，离开后将丢失。",
        okText: "放弃修改",
        cancelText: "继续编辑",
        okType: "danger",
        onOk: () => {
          discardConfirmationOpen.current = false;
          onDiscard();
          setProfileDirty(false);
        },
        onCancel: () => {
          discardConfirmationOpen.current = false;
          onCancel?.();
        },
      });
    },
    [profileDirty, savingProfile],
  );

  useEffect(() => {
    if (!open || (!profileDirty && !savingProfile)) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [open, profileDirty, savingProfile]);

  const blocker = useBlocker(open && (profileDirty || savingProfile));
  const onBlockedNavigation = useEffectEvent((proceed: () => void, reset: () => void) => {
    confirmDiscard(proceed, reset);
  });
  useEffect(() => {
    if (blocker.state === "blocked") onBlockedNavigation(blocker.proceed, blocker.reset);
  }, [blocker]);

  const loadDetail = useCallback(
    async (errorTitle = "用户详情加载失败") => {
      if (!open || !username || !mountedRef.current) return;
      const request = detailRequests.start();
      setLoading(true);
      try {
        const nextDetail = await getUser(username);
        if (!request.isCurrent()) return;
        setDetail(nextDetail);
        setLoadError(undefined);
        if (!nextDetail.allowedActions.editProfile.allowed) {
          setEditingProfile(false);
          setProfileDirty(false);
        }
      } catch (error) {
        if (request.isCurrent()) {
          setLoadError({ title: errorTitle, description: error instanceof Error ? error.message : "请稍后重试" });
        }
      } finally {
        if (request.isCurrent()) setLoading(false);
      }
    },
    [detailRequests, open, username],
  );

  useEffect(() => {
    mountedRef.current = true;
    void loadDetail();
    return () => {
      mountedRef.current = false;
      detailRequests.invalidate();
    };
  }, [detailRequests, loadDetail]);

  const handleError = (err: unknown) => message.error(err instanceof Error ? err.message : "操作失败");

  const refresh = async (errorTitle = "操作已完成，但详情刷新失败") => {
    await loadDetail(errorTitle);
    try {
      await onChanged();
    } catch {
      message.warning("操作已完成，但列表刷新失败");
    }
  };

  const saveProfile = async (data: Parameters<typeof updateUser>[1]) => {
    if (!detail?.allowedActions.editProfile.allowed || savingProfile) return false;
    setSavingProfile(true);
    try {
      try {
        const outcome = await updateUser(detail.username, data);
        if (outcome.changed) message.success("更新成功");
        else message.info("无需修改");
      } catch (error) {
        handleError(error);
        return false;
      }
      setEditingProfile(false);
      setProfileDirty(false);
      await refresh("基本信息已保存，但详情刷新失败");
      return true;
    } finally {
      setSavingProfile(false);
    }
  };

  const onUnlinkWecom = (binding?: UserWecomExternalBinding) => {
    if (!detail?.allowedActions.unlinkWecom?.allowed) return;
    if (binding ? !detail.externalWecomBindings?.some(({ id }) => id === binding.id) : !detail.wxId) return;
    Modal.confirm({
      title: `解除 ${detail.name} 的企业微信绑定？`,
      content: (
        <>
          {binding && (
            <div>
              所选身份 {binding.maskedOpenId}（#{binding.id}）
            </div>
          )}
          用户可重新扫码验证 IAM 账号并建立绑定。现有会话按原规则继续，可在会话管理中撤销。
        </>
      ),
      okText: "确认解绑",
      okType: "danger",
      onOk: async () => {
        try {
          const outcome = binding
            ? await unlinkUserWecomExternalBinding(detail.username, binding.id)
            : await unlinkUserWecom(detail.username);
          if (outcome.changed) message.success("企业微信绑定已解除");
          else message.info("所选企业微信绑定已解除");
        } catch (error) {
          handleError(error);
          return;
        }
        await refresh();
      },
    });
  };

  const onStatusChange = async (status: UserStatus) => {
    if (!detail || statusInFlight.current) return;
    statusInFlight.current = true;
    setChangingStatus(true);
    try {
      try {
        const outcome = await updateUserStatus(detail.username, status);
        if (outcome.changed) message.success("状态已更新");
        else message.info("状态无需修改");
      } catch (err) {
        handleError(err);
        return;
      }
      await refresh();
    } finally {
      statusInFlight.current = false;
      if (mountedRef.current) setChangingStatus(false);
    }
  };

  const onDelete = () => {
    if (!detail) return;
    Modal.confirm({
      title: `删除用户 ${detail.name}？`,
      content:
        "软删除后用户将不再可见。存在开放任职或未结束的应用委托时无法删除，请先处理任职或在委托管理中结束相关委托。",
      okType: "danger",
      onOk: async () => {
        try {
          const outcome = await deleteUser(detail.username);
          if (outcome.changed) message.success("已删除");
          else message.info("无需删除");
        } catch (err) {
          handleError(err);
          return;
        }
        if (mountedRef.current) onClose();
        try {
          await onChanged();
        } catch {
          message.warning("操作已完成，但列表刷新失败");
        }
      },
    });
  };

  const onResign = () => {
    if (!detail) return;
    Modal.confirm({
      title: `办理用户 ${detail.name} 离职？`,
      content: "该操作将结束全部开放任职并停用用户，提交后会尝试撤销现有会话。",
      okType: "danger",
      onOk: async () => {
        try {
          const outcome = await resignUser(detail.username);
          if (outcome.changed) message.success("离职已完成");
          else message.info("已处于离职状态，无需修改");
        } catch (err) {
          handleError(err);
          return;
        }
        await refresh();
      },
    });
  };

  const employmentColumns: ColumnsType<EmploymentRow> = [
    {
      title: "任职信息",
      key: "employment",
      fixed: "left",
      width: 200,
      render: (_: unknown, row) => (
        <Space orientation="vertical" size={4} style={{ width: "100%", minWidth: 0 }}>
          <Typography.Text strong style={{ fontSize: 13, overflowWrap: "anywhere" }}>
            {formatEmploymentOrgPath(row)}
          </Typography.Text>
          <Space size={6} wrap>
            {access.canAccessEmployment && row.managementPath ? (
              <Link to={row.managementPath} style={{ fontSize: 12, overflowWrap: "anywhere" }}>
                {formatEmploymentPosition(row)}
              </Link>
            ) : (
              <Typography.Text type="secondary" style={{ fontSize: 12, overflowWrap: "anywhere" }}>
                {formatEmploymentPosition(row)}
              </Typography.Text>
            )}
            <StatusTag domain="employment" status={row.status} />
            {row.isPrimary ? <Tag style={{ marginInlineEnd: 0 }}>主岗</Tag> : null}
          </Space>
        </Space>
      ),
    },
    {
      title: "任职期间",
      key: "period",
      width: 120,
      render: (_: unknown, row) => (
        <div style={{ fontSize: 12, lineHeight: "24px" }}>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              开始{" "}
            </Typography.Text>
            {row.startTime ?? "—"}
          </div>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              结束{" "}
            </Typography.Text>
            {row.endTime ?? "—"}
          </div>
        </div>
      ),
    },
  ];

  if (access.canAccessOrganizationResponsibility) {
    employmentColumns.push({
      title: "组织责任",
      key: "responsibilities",
      width: 210,
      render: (_: unknown, row: EmploymentRow) => (
        <EmploymentResponsibilitySummary key={`${row.id}-${row.status}`} employmentId={row.id} compact />
      ),
    });
  }

  if (access.canAccessEmployment) {
    employmentColumns.push({
      title: "操作",
      key: "action",
      width: 150,
      render: (_: unknown, row: EmploymentRow) => {
        const hasAllowedAction = Object.values(row.allowedActions).some((decision) => decision.allowed);
        if (!row.managementPath && !hasAllowedAction) return null;
        return (
          <ConfigProvider componentSize="small">
            <Space size={[12, 0]} wrap>
              <AuthorizationActionButton
                decision={row.allowedActions.transfer}
                onClick={() => setTransferEmployment(row)}
                style={employmentTableActionStyle}
                type="link"
              >
                转岗
              </AuthorizationActionButton>
              <EmploymentPrimaryActions
                decision={row.isPrimary ? row.allowedActions.clearPrimary : row.allowedActions.setPrimary}
                buttonStyle={employmentTableActionStyle}
                buttonType="link"
                employment={row}
                onSuccess={refresh}
              />
              <EmploymentLifecycleActions
                buttonStyle={employmentTableActionStyle}
                buttonType="link"
                decisions={row.allowedActions}
                employment={row}
                onSuccess={refresh}
              />
            </Space>
          </ConfigProvider>
        );
      },
    });
  }

  return (
    <>
      {access.canAccessEmployment && (
        <>
          <EmploymentFormModal
            open={employmentFormOpen}
            presetUsername={detail?.username}
            presetName={detail?.name}
            presetUserStatus={detail?.status}
            onOpenChange={setEmploymentFormOpen}
            onSuccess={async () => {
              setEmploymentFormOpen(false);
              await refresh();
            }}
          />
          <TransferModal
            open={transferEmployment !== null}
            employment={transferEmployment}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setTransferEmployment(null);
            }}
            onSuccess={async () => {
              setTransferEmployment(null);
              await refresh();
            }}
          />
        </>
      )}
      <Drawer
        rootClassName={userStyles.drawer}
        size={840}
        open={open}
        onClose={() => {
          confirmDiscard(onClose);
        }}
        closable={!savingProfile}
        keyboard={!savingProfile}
        mask={{ closable: !savingProfile }}
        destroyOnHidden
        classNames={{ header: styles["drawer-header"], extra: styles["drawer-actions"] }}
        styles={{
          header: { padding: "14px 20px" },
          body: { padding: "16px 20px", background: "#f9fafb" },
        }}
        title={
          detail ? (
            <Space size={6} wrap>
              <span>{detail.name}</span>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {detail.username}
              </Typography.Text>
              <StatusTag domain="user" status={detail.status} />
            </Space>
          ) : (
            "用户详情"
          )
        }
        extra={
          detail &&
          !editingProfile &&
          !savingProfile && (
            <DetailHeaderActions>
              <AuthorizationActionButton
                decision={detail.allowedActions.editProfile}
                icon={<EditOutlined aria-hidden />}
                type="primary"
                onClick={() => {
                  setActiveTab("details");
                  setEditingProfile(true);
                }}
              >
                编辑
              </AuthorizationActionButton>
              <Space size={8}>
                {changingStatus ? (
                  <Button disabled loading>
                    状态
                  </Button>
                ) : (
                  <AuthorizationActionDropdown
                    decision={detail.allowedActions.changeStatus}
                    menu={{
                      items: getUserStatusOptions()
                        .filter((o) => o.value !== detail.status)
                        .map((o) => ({
                          key: String(o.value),
                          label: `切为「${o.label}」`,
                          onClick: () => onStatusChange(o.value as UserStatus),
                        })),
                    }}
                  >
                    <Space size={6}>
                      状态
                      <DownOutlined aria-hidden style={{ fontSize: 10 }} />
                    </Space>
                  </AuthorizationActionDropdown>
                )}
                <AuthorizationActionButton
                  decision={detail.allowedActions.resetPassword}
                  icon={<KeyOutlined aria-hidden />}
                  onClick={() =>
                    confirmResetPassword({
                      username: detail.username,
                      name: detail.name,
                      onSuccess: refresh,
                    })
                  }
                >
                  重置密码
                </AuthorizationActionButton>
              </Space>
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
          <Tabs
            activeKey={activeTab}
            onChange={(key) => {
              if (!savingProfile) setActiveTab(key);
            }}
            items={[
              {
                key: "details",
                label: "用户信息",
                children: (
                  <div className={styles.content}>
                    <UserBasicInformation
                      detail={detail}
                      editing={editingProfile}
                      saving={savingProfile}
                      onCancel={() => confirmDiscard(() => setEditingProfile(false))}
                      onSave={saveProfile}
                      onDirtyChange={setProfileDirty}
                      onUnlinkWecom={onUnlinkWecom}
                    />
                    <section
                      aria-label="雇佣信息"
                      className={styles.section}
                      inert={savingProfile}
                      style={{ background: token.colorBgContainer, borderColor: token.colorBorderSecondary }}
                    >
                      <div className={styles["section-header"]}>
                        <Space size={8}>
                          <Typography.Title level={5} className={styles["section-title"]}>
                            雇佣信息
                          </Typography.Title>
                          <Tag style={{ marginInlineEnd: 0 }}>{employments.length}</Tag>
                        </Space>
                        <Space size={[12, 8]} wrap>
                          <Checkbox
                            checked={showEndedEmployments}
                            onChange={(event) => setShowEndedEmployments(event.target.checked)}
                            style={{ fontSize: 12 }}
                          >
                            显示已结束任职
                          </Checkbox>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {visibleEmployments.length} / {employments.length} 条
                          </Typography.Text>
                          {access.canCreateEmployment && (
                            <Tooltip
                              title={
                                detail.status === UserStatus.Disable
                                  ? "用户已停用，请由有权限的管理员恢复账号后再新增任职"
                                  : undefined
                              }
                            >
                              <span>
                                <Button
                                  size="small"
                                  type="primary"
                                  disabled={detail.status === UserStatus.Disable}
                                  onClick={() => setEmploymentFormOpen(true)}
                                >
                                  + 新增雇佣
                                </Button>
                              </span>
                            </Tooltip>
                          )}
                        </Space>
                      </div>
                      <Typography.Paragraph className={userStyles["mobile-table-hint"]}>
                        左右滑动查看任职详情
                      </Typography.Paragraph>
                      <ConfigProvider
                        theme={{
                          token: { fontSize: 13 },
                          components: { Table: { headerBg: token.colorFillAlter, cellPaddingBlockSM: 10 } },
                        }}
                      >
                        <Table<EmploymentRow>
                          rowKey="id"
                          size="small"
                          tableLayout="fixed"
                          columns={employmentColumns}
                          dataSource={visibleEmployments}
                          pagination={false}
                          scroll={{
                            x:
                              360 +
                              (access.canAccessOrganizationResponsibility ? 210 : 0) +
                              (access.canAccessEmployment ? 150 : 0),
                          }}
                          locale={{
                            emptyText: showEndedEmployments || employments.length === 0 ? "暂无雇佣" : "暂无未结束任职",
                          }}
                        />
                      </ConfigProvider>
                    </section>
                    {!editingProfile && !savingProfile && (
                      <section aria-label="危险操作" className={userStyles["danger-section"]}>
                        <div>
                          <Typography.Title level={5}>危险操作</Typography.Title>
                          <Typography.Text type="secondary">
                            离职将结束开放任职并停用账号；删除前需处理关联记录。
                          </Typography.Text>
                        </div>
                        <DetailHeaderActions>
                          <AuthorizationActionButton
                            danger
                            decision={detail.allowedActions.resign}
                            onClick={onResign}
                            icon={<LogoutOutlined aria-hidden />}
                          >
                            离职
                          </AuthorizationActionButton>
                          <AuthorizationActionButton
                            danger
                            decision={detail.allowedActions.delete}
                            onClick={onDelete}
                            icon={<DeleteOutlined aria-hidden />}
                          >
                            删除
                          </AuthorizationActionButton>
                        </DetailHeaderActions>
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
                      disabled: savingProfile,
                      children: (
                        <section
                          aria-label="操作日志"
                          className={styles.section}
                          style={{ background: token.colorBgContainer, borderColor: token.colorBorderSecondary }}
                        >
                          <AuditLogTable
                            fixedConditions={{ targetType: "user", targetCode: detail.username }}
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
