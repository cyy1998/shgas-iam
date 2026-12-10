import EntityDetailDrawer from "@admin/components/detail/EntityDetailDrawer";
import StatusTag from "@admin/components/StatusTag";
import AuditLogTable from "@admin/features/audit/AuditLogTable";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import { getRole, type RoleDetailVo, type RoleUpdateInput, updateRole } from "@admin/services/role";
import { Empty, message, Space, Typography } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import RoleAssignmentsSection from "./RoleAssignmentsSection";
import RoleBasicInformation from "./RoleBasicInformation";

type Props = {
  open: boolean;
  roleCode: string | null;
  onOpenChange: (open: boolean) => void;
  onChanged: () => Promise<void> | void;
  initialEditing?: boolean;
};

export default function RoleDetailDrawer(props: Props) {
  return <RoleDetailDrawerContent key={props.open ? props.roleCode : "closed"} {...props} />;
}

function RoleDetailDrawerContent({ open, roleCode, onOpenChange, onChanged, initialEditing = false }: Props) {
  const detailRequests = useRequestSequence();
  const mountedRef = useRef(false);
  const [detail, setDetail] = useState<RoleDetailVo | null>(null);
  const [loading, setLoading] = useState(open && roleCode !== null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState(initialEditing);
  const [saving, setSaving] = useState(false);

  const handleError = useCallback((err: unknown) => message.error(err instanceof Error ? err.message : "操作失败"), []);

  const load = useCallback(
    async (refreshFailurePrefix?: string) => {
      if (!open || !roleCode || !mountedRef.current) return;
      const request = detailRequests.start();
      setLoading(true);
      setLoadError(null);
      try {
        const nextDetail = await getRole(roleCode);
        if (request.isCurrent()) setDetail(nextDetail);
      } catch (error) {
        if (!request.isCurrent()) return;
        const description = error instanceof Error ? error.message : "请稍后重试";
        if (refreshFailurePrefix) message.error(`${refreshFailurePrefix}：${description}`);
        else setLoadError(description);
      } finally {
        if (request.isCurrent()) setLoading(false);
      }
    },
    [open, roleCode, detailRequests],
  );

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
      detailRequests.invalidate();
    };
  }, [load, detailRequests]);

  const saveProfile = async (data: RoleUpdateInput) => {
    if (!detail || saving) return false;
    setSaving(true);
    try {
      try {
        const outcome = await updateRole(detail.roleCode, data);
        if (outcome.changed) message.success("角色已更新");
        else message.info("无需修改");
      } catch (error) {
        handleError(error);
        return false;
      }
      setEditing(false);
      await load("角色已保存，但详情刷新失败");
      try {
        await onChanged();
      } catch (error) {
        message.error(`角色已保存，但列表刷新失败：${error instanceof Error ? error.message : "请稍后重试"}`);
      }
      return true;
    } finally {
      setSaving(false);
    }
  };

  const onAssignmentsChanged = () => {
    void load("角色详情刷新失败");
    void onChanged();
  };

  return (
    <EntityDetailDrawer
      open={open}
      onClose={() => {
        if (!saving) onOpenChange(false);
      }}
      busy={saving}
      loading={loading}
      hasDetail={detail !== null}
      loadError={loadError ? { type: "error", title: "角色详情加载失败", description: loadError } : undefined}
      onRetry={() => void load()}
      empty={<Empty />}
      title={
        detail ? (
          <Space size={6} wrap>
            <span>{detail.roleName}</span>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {detail.roleCode}
            </Typography.Text>
            <StatusTag domain="role" status={detail.status} />
          </Space>
        ) : (
          "角色详情"
        )
      }
      detailsLabel="角色信息"
      detailsContent={
        detail && (
          <>
            <RoleBasicInformation
              detail={detail}
              editing={editing}
              saving={saving}
              onEdit={() => setEditing(true)}
              onCancel={() => setEditing(false)}
              onSave={saveProfile}
            />
            <RoleAssignmentsSection
              roleCode={detail.roleCode}
              assignmentCount={detail.assignmentCount}
              saving={saving}
              onChanged={onAssignmentsChanged}
              onError={handleError}
            />
          </>
        )
      }
      auditLogContent={
        detail && (
          <AuditLogTable
            fixedConditions={{ targetType: "role", targetCode: detail.roleCode }}
            pageSize={10}
            search={false}
            size="small"
          />
        )
      }
    />
  );
}
