import styles from "@admin/components/detail/DetailDrawer.module.less";
import { formatOrganizationResponsibilityType } from "@admin/domain/organization-responsibility";
import type { OrganizationResponsibilityAssignmentView } from "@admin/services/organization-responsibility";
import { StopOutlined } from "@ant-design/icons";
import {
  ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS,
  type OrganizationResponsibilityAssignmentLifecycleCommand as OrganizationResponsibilityAssignmentLifecycleCommandType,
} from "@iam/contracts-directory";
import { Button, Modal, theme } from "antd";

export default function OrganizationResponsibilityAssignmentLifecycleActions({
  loading,
  assignment,
  onCommand,
}: {
  loading: boolean;
  assignment: OrganizationResponsibilityAssignmentView;
  onCommand: (command: OrganizationResponsibilityAssignmentLifecycleCommandType) => Promise<void>;
}) {
  const { token } = theme.useToken();
  const { allowedActions, targetOrganization, type, holder } = assignment;
  if (!allowedActions.pause.allowed && !allowedActions.resume.allowed && !allowedActions.end.allowed) return null;

  const confirmEnd = () => {
    Modal.confirm({
      title: "结束责任任命？",
      content: (
        <>
          <p>{`目标组织：${targetOrganization.orgName}（${targetOrganization.orgCode}）`}</p>
          <p>{`责任类型：${formatOrganizationResponsibilityType(type)}`}</p>
          <p>{`持有人：${holder.user.name}（${holder.user.username}），${holder.organization.orgName} / ${holder.position.posName}`}</p>
          <p>结束后不可恢复；如需重新任命，必须创建新的责任任命。</p>
        </>
      ),
      okText: "确认结束",
      okButtonProps: { danger: true },
      cancelText: "取消",
      onOk: () => onCommand(ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.End),
    });
  };

  return (
    <>
      {allowedActions.pause.allowed && (
        <Button
          loading={loading}
          onClick={() => void onCommand(ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.Pause)}
        >
          暂停任命
        </Button>
      )}
      {allowedActions.resume.allowed && (
        <Button
          loading={loading}
          type="primary"
          onClick={() => void onCommand(ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.Resume)}
        >
          恢复任命
        </Button>
      )}
      {allowedActions.end.allowed && (
        <div className={styles["header-danger-actions"]} style={{ borderColor: token.colorBorderSecondary }}>
          <Button
            color="danger"
            variant="filled"
            icon={<StopOutlined aria-hidden />}
            style={
              !loading
                ? { borderColor: token.colorErrorBorder, color: token.colorErrorTextActive, fontWeight: 500 }
                : undefined
            }
            disabled={loading}
            title={loading ? "正在更新责任任命" : undefined}
            onClick={confirmEnd}
          >
            结束任命
          </Button>
        </div>
      )}
    </>
  );
}
