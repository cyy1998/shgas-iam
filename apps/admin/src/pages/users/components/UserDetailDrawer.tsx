import AuthorizationActionButton from "@admin/components/AuthorizationActionButton";
import AuthorizationActionDropdown from "@admin/components/AuthorizationActionDropdown";
import DetailHeaderActions from "@admin/components/detail/DetailHeaderActions";
import EntityDetailDrawer from "@admin/components/detail/EntityDetailDrawer";
import StatusTag from "@admin/components/StatusTag";
import { useUnsavedChangesGuard } from "@admin/components/useUnsavedChangesGuard";
import AuditLogTable from "@admin/features/audit/AuditLogTable";
import { useAccess } from "@admin/hooks/useAccess";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import { getUser, type UserDetailVo, updateUser } from "@admin/services/user";
import { DeleteOutlined, DownOutlined, EditOutlined, KeyOutlined, LogoutOutlined } from "@ant-design/icons";
import { getUserStatusOptions, type UserStatus } from "@iam/contracts-core";
import { Button, message, Space, Typography } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import { useUserAccountActions } from "../hooks/useUserAccountActions";
import { confirmResetPassword } from "./ResetPasswordModal";
import UserBasicInformation from "./UserBasicInformation";
import userStyles from "./UserDetail.module.less";
import UserEmploymentsSection from "./UserEmploymentsSection";

type Props = {
  open: boolean;
  username: string | null;
  onClose: () => void;
  onChanged: () => Promise<void> | void;
};

export default function UserDetailDrawer(props: Props) {
  return <UserDetailDrawerContent key={props.open ? props.username : "closed"} {...props} />;
}

function UserDetailDrawerContent({ open, username, onClose, onChanged }: Props) {
  const access = useAccess();
  const [detail, setDetail] = useState<UserDetailVo | null>(null);
  const [loading, setLoading] = useState(open && username !== null);
  const [loadError, setLoadError] = useState<{ title: string; description: string }>();
  const detailRequests = useRequestSequence();
  const mountedRef = useRef(false);
  const [activeTab, setActiveTab] = useState("details");
  const [editingProfile, setEditingProfile] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileDirty, setProfileDirty] = useState(false);
  const { confirmDiscard } = useUnsavedChangesGuard({
    when: open && profileDirty,
    busy: open && savingProfile,
    content: "用户资料的修改尚未保存，离开后将丢失。",
    cancelText: "继续编辑",
    onDiscard: () => setProfileDirty(false),
  });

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

  const refreshList = async () => {
    try {
      await onChanged();
    } catch {
      message.warning("操作已完成，但列表刷新失败");
    }
  };

  const refresh = async (errorTitle = "操作已完成，但详情刷新失败") => {
    await loadDetail(errorTitle);
    await refreshList();
  };

  const { changingStatus, onStatusChange, onUnlinkWecom, onDelete, onResign } = useUserAccountActions({
    detail,
    onChanged: refresh,
    onDeleted: async () => {
      if (mountedRef.current) onClose();
      await refreshList();
    },
    onError: handleError,
  });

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

  return (
    <EntityDetailDrawer
      rootClassName={userStyles.drawer}
      open={open}
      onClose={() => confirmDiscard(onClose)}
      busy={savingProfile}
      loading={loading}
      hasDetail={detail !== null}
      loadError={loadError}
      onRetry={loadError && (() => loadDetail(loadError.title))}
      activeTab={activeTab}
      onActiveTabChange={setActiveTab}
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
                <Button disabled loading title="正在更新用户状态">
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
      detailsLabel="用户信息"
      detailsContent={
        detail && (
          <>
            <UserBasicInformation
              detail={detail}
              editing={editingProfile}
              saving={savingProfile}
              onCancel={() => confirmDiscard(() => setEditingProfile(false))}
              onSave={saveProfile}
              onDirtyChange={setProfileDirty}
              onUnlinkWecom={onUnlinkWecom}
            />
            <UserEmploymentsSection detail={detail} saving={savingProfile} onChanged={refresh} />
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
          </>
        )
      }
      auditLogContent={
        detail &&
        access.canAccessAudit && (
          <AuditLogTable
            fixedConditions={{ targetType: "user", targetCode: detail.username }}
            pageSize={10}
            search={false}
            size="small"
          />
        )
      }
    />
  );
}
