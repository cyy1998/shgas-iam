import AuthorizationActionButton from "@admin/components/AuthorizationActionButton";
import { clearPrimaryEmployment, type EmploymentVo, setPrimaryEmployment } from "@admin/services/employment";
import { EmploymentStatus } from "@iam/contracts-core";
import type { AdminAuthorizationDecision } from "@iam/contracts-directory";
import type { ButtonProps } from "antd";
import { Modal, message } from "antd";
import { refreshAfterMutation } from "./internal/refresh-after-mutation";

type EmploymentPrimary = Pick<EmploymentVo, "id" | "isPrimary" | "position" | "status" | "user">;

type Props = {
  buttonStyle?: ButtonProps["style"];
  buttonType?: ButtonProps["type"];
  decision: AdminAuthorizationDecision;
  employment: EmploymentPrimary;
  onSuccess: () => Promise<void> | void;
};

export default function EmploymentPrimaryActions({ buttonStyle, buttonType, decision, employment, onSuccess }: Props) {
  const handleError = (error: unknown) => message.error(error instanceof Error ? error.message : "操作失败");

  if (employment.status === EmploymentStatus.Disable) return null;

  const nextPrimary = !employment.isPrimary;
  const submit = async () => {
    try {
      const outcome = nextPrimary
        ? await setPrimaryEmployment(employment.id)
        : await clearPrimaryEmployment(employment.id);
      if (outcome.changed) message.success(nextPrimary ? "已设为主岗" : "已取消主岗");
      else message.info("无需修改");
    } catch (error) {
      handleError(error);
      return;
    }
    await refreshAfterMutation(onSuccess);
  };

  const confirm = () => {
    Modal.confirm({
      title: nextPrimary
        ? `将 ${employment.user.name} 的主岗设为 ${employment.position.posName}？`
        : `取消 ${employment.user.name} 的主任职？`,
      content: nextPrimary
        ? "该用户的其它 Open Employment 将不再是主任职。"
        : "取消后该用户可以暂时没有主任职，系统不会自动补位。",
      okText: nextPrimary ? "设为主岗" : "取消主岗",
      onOk: submit,
    });
  };

  return (
    <AuthorizationActionButton decision={decision} onClick={confirm} style={buttonStyle} type={buttonType}>
      {nextPrimary ? "设主岗" : "取消主岗"}
    </AuthorizationActionButton>
  );
}
