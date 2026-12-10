import AuthorizationActionButton from "@admin/components/AuthorizationActionButton";
import { type EmploymentVo, endEmployment, pauseEmployment, resumeEmployment } from "@admin/services/employment";
import { EmploymentStatus } from "@iam/contracts-core";
import type { AdminEmploymentAllowedActions } from "@iam/contracts-directory";
import type { ButtonProps } from "antd";
import { Button, Modal, message, Space } from "antd";
import { useRef, useState } from "react";
import { refreshAfterMutation } from "./internal/refresh-after-mutation";

type EmploymentLifecycle = Pick<EmploymentVo, "id" | "organization" | "position" | "status">;

type Props = {
  buttonStyle?: ButtonProps["style"];
  buttonType?: ButtonProps["type"];
  endButtonProps?: Pick<ButtonProps, "color" | "variant" | "icon" | "style">;
  decisions: Pick<AdminEmploymentAllowedActions, "end" | "pause" | "resume">;
  employment: EmploymentLifecycle;
  onSuccess: () => Promise<void> | void;
};

export default function EmploymentLifecycleActions({
  buttonStyle,
  buttonType,
  endButtonProps,
  decisions,
  employment,
  onSuccess,
}: Props) {
  const resumeInFlight = useRef(false);
  const [resuming, setResuming] = useState(false);

  if (employment.status === EmploymentStatus.Disable) return null;

  const orgPath =
    employment.organization.fullOrgPath?.map((node) => node.orgName).join(" / ") ||
    employment.organization.assignedOrg.orgName;
  const target = `${orgPath} / ${employment.position.posName}`;

  const runMutation = async (mutate: () => Promise<{ changed: boolean }>, successText: string) => {
    try {
      const outcome = await mutate();
      if (outcome.changed) message.success(successText);
      else message.info("无需修改");
    } catch (error) {
      message.error(error instanceof Error ? error.message : "操作失败");
      return;
    }
    await refreshAfterMutation(onSuccess);
  };

  const confirmPause = () => {
    Modal.confirm({
      title: "确认暂停该任职？",
      content: (
        <>
          <div>{target}</div>
          <div>该任职下所有启用中的责任任命也会一并暂停；恢复任职后，责任任命仍需逐条恢复。</div>
        </>
      ),
      okText: "暂停任职",
      onOk: () => runMutation(() => pauseEmployment(employment.id), "已暂停任职及其启用中的责任任命"),
    });
  };

  const resume = async () => {
    if (resumeInFlight.current) return;
    resumeInFlight.current = true;
    setResuming(true);
    const expectedAncestorOrgCode =
      employment.organization.companyNodes.at(-1)?.orgCode ?? employment.organization.assignedOrg.orgCode;
    try {
      await runMutation(
        () => resumeEmployment(employment.id, expectedAncestorOrgCode),
        "已按有效期处理恢复，请查看任职状态。责任任命须单独恢复。",
      );
    } finally {
      resumeInFlight.current = false;
      setResuming(false);
    }
  };

  const confirmEnd = () => {
    Modal.confirm({
      title: "确认结束该任职？",
      content: (
        <>
          <div>{target}</div>
          <div>结束后不可恢复；该任职下所有开放责任任命会一并结束，后续新任职不会继承这些责任。</div>
        </>
      ),
      okText: "结束任职",
      okType: "danger",
      onOk: () => runMutation(() => endEmployment(employment.id), "已结束"),
    });
  };

  return (
    <Space size="small">
      {employment.status !== EmploymentStatus.Pause ? (
        <AuthorizationActionButton
          decision={decisions.pause}
          onClick={confirmPause}
          style={buttonStyle}
          type={buttonType}
        >
          暂停
        </AuthorizationActionButton>
      ) : resuming ? (
        <Button disabled loading style={buttonStyle} type={buttonType}>
          恢复
        </Button>
      ) : (
        <AuthorizationActionButton decision={decisions.resume} onClick={resume} style={buttonStyle} type={buttonType}>
          恢复
        </AuthorizationActionButton>
      )}
      <AuthorizationActionButton
        {...endButtonProps}
        danger
        decision={decisions.end}
        onClick={confirmEnd}
        style={endButtonProps?.style ?? buttonStyle}
        type={buttonType}
      >
        结束
      </AuthorizationActionButton>
    </Space>
  );
}
