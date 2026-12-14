import AuthorizationActionButton from "@admin/components/AuthorizationActionButton";
import styles from "@admin/components/detail/DetailDrawer.module.less";
import DetailHeaderActions from "@admin/components/detail/DetailHeaderActions";
import EntityDetailDrawer from "@admin/components/detail/EntityDetailDrawer";
import StatusTag from "@admin/components/StatusTag";
import { useUnsavedChangesGuard } from "@admin/components/useUnsavedChangesGuard";
import AuditLogTable from "@admin/features/audit/AuditLogTable";
import EmploymentLifecycleActions from "@admin/features/employment/EmploymentLifecycleActions";
import EmploymentPrimaryActions from "@admin/features/employment/EmploymentPrimaryActions";
import TransferModal from "@admin/features/employment/TransferModal";
import EmploymentResponsibilitySummary from "@admin/features/organization-responsibility/EmploymentResponsibilitySummary";
import { useAccess } from "@admin/hooks/useAccess";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import {
  type EmploymentDetailVo,
  type EmploymentUpdateParams,
  getEmployment,
  updateEmployment,
} from "@admin/services/employment";
import { StopOutlined, SwapOutlined } from "@ant-design/icons";
import { message, Space, Tag, Typography, theme } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import EmploymentBasicInformation from "./EmploymentBasicInformation";

type Props = {
  open: boolean;
  employmentId: number | null;
  onClose: () => void;
  onChanged?: () => Promise<void> | void;
};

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
  const [transferOpen, setTransferOpen] = useState(false);
  const canEditPeriod = detail?.allowedActions.editPeriod.allowed ?? false;
  const canEditDescription = detail?.allowedActions.editDescription.allowed ?? false;

  const { confirmDiscard } = useUnsavedChangesGuard({
    when: open && dirty,
    busy: open && saving,
    content: "任职信息的修改尚未保存，离开后将丢失。",
    cancelText: "继续编辑",
    onDiscard: () => setDirty(false),
  });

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
    <EntityDetailDrawer
      open={open}
      onClose={() => confirmDiscard(onClose)}
      busy={saving}
      loading={loading}
      hasDetail={detail !== null}
      loadError={loadError}
      onRetry={loadError && (() => loadDetail(loadError.title))}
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
      detailsLabel="任职信息"
      detailsContent={
        detail && (
          <>
            <EmploymentBasicInformation
              detail={detail}
              editing={editing}
              saving={saving}
              canEditPeriod={canEditPeriod}
              canEditDescription={canEditDescription}
              onEdit={() => setEditing(true)}
              onCancel={() => confirmDiscard(() => setEditing(false))}
              onSave={saveEdit}
              onDirtyChange={setDirty}
            />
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
        )
      }
      auditLogContent={
        detail &&
        access.canAccessAudit && (
          <AuditLogTable
            fixedConditions={{ targetType: "employment", targetId: detail.id }}
            pageSize={10}
            search={false}
            size="small"
          />
        )
      }
    />
  );
}
