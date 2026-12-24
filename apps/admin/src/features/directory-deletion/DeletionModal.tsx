import { useSingleFlight } from "@admin/hooks/useSingleFlight";
import {
  confirmDeletion,
  type DeletionPreview,
  type DeletionTarget,
  previewDeletion,
} from "@admin/services/directory-deletion";
import {
  ClientDelegationStatus,
  EmploymentStatus,
  OrganizationResponsibilityAssignmentStatus,
} from "@iam/contracts-core";
import { Alert, Button, Modal, message, Spin } from "antd";
import { useEffect, useState } from "react";

type Ready = Extract<DeletionPreview, { state: "ready" }>;
type Props = {
  target: DeletionTarget;
  onClose: () => void;
  onDeleted: () => void;
  onViewChildren?: () => void;
};

function Impact({ employments, assignments, delegations }: Ready) {
  const ending = new Set(employments.map((row) => row.id));
  return (
    <>
      {employments.length > 0 && (
        <>
          <h4>结束任职（{employments.length}）</h4>
          <ul>
            {employments.map((row) => (
              <li key={row.id}>
                {row.name}（{row.username}） · {row.orgName}（{row.orgCode}） · {row.posName}（{row.posCode}） ·{" "}
                {row.status === EmploymentStatus.Pending
                  ? "待生效"
                  : row.status === EmploymentStatus.Pause
                    ? "暂停"
                    : "启用"}
                {row.isPrimary ? " · 主岗" : ""}
                {row.startTime && ` · ${row.startTime} 起`}
                {row.endTime && ` · ${row.endTime} 止`}
              </li>
            ))}
          </ul>
        </>
      )}
      {assignments.length > 0 && (
        <>
          <h4>结束责任任命（{assignments.length}）</h4>
          <ul>
            {assignments.map((row) => (
              <li key={row.id}>
                {row.name}（{row.username}） · {row.orgName}（{row.orgCode}） · {row.posName}（{row.posCode}） →{" "}
                {row.targetOrgName}（{row.targetOrgCode}） · {row.typeName}（{row.typeCode}） ·{" "}
                {row.status === OrganizationResponsibilityAssignmentStatus.Pause ? "暂停" : "启用"}
                {!ending.has(row.employmentId) && " · 仅结束任命，保留任职"}
              </li>
            ))}
          </ul>
        </>
      )}
      {delegations.length > 0 && (
        <>
          <h4>结束应用委托（{delegations.length}）</h4>
          <p>包括暂停、尚未开始或已自然到期但未手动结束的委托。</p>
          <ul>
            {delegations.map((row) => (
              <li key={row.id}>
                {row.clientName}（{row.clientCode}） · {row.delegator} → {row.delegatee} ·{" "}
                {row.status === ClientDelegationStatus.Pause ? "暂停" : "启用"} ·{" "}
                {new Date(row.startTime).toLocaleString()} 至 {new Date(row.endTime).toLocaleString()}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

export default function DeletionModal({ target, onClose, onDeleted, onViewChildren }: Props) {
  const [preview, setPreview] = useState<DeletionPreview | { state: "loading" } | { state: "error"; message: string }>({
    state: "loading",
  });
  const { active, tryAcquire } = useSingleFlight();
  useEffect(() => {
    if (preview.state !== "loading") return;
    let current = true;
    previewDeletion(target).then(
      (result) => {
        if (current) setPreview(result);
      },
      (err) => {
        if (current) setPreview({ state: "error", message: err instanceof Error ? err.message : "预览失败" });
      },
    );
    return () => {
      current = false;
    };
  }, [target, preview.state]);

  async function submit() {
    if (preview.state !== "ready") return;
    const release = tryAcquire();
    if (!release) return;
    try {
      await confirmDeletion(preview.target, preview.version);
      message.success("已删除");
      onClose();
      onDeleted();
    } catch (err) {
      setPreview({ state: "error", message: err instanceof Error ? err.message : "删除失败，请重新预览。" });
    } finally {
      release();
    }
  }

  const label = target.kind === "organization" ? "组织" : "岗位";
  const name = "target" in preview ? preview.target.name : target.name;
  const hasImpact =
    preview.state === "ready" &&
    preview.employments.length + preview.assignments.length + preview.delegations.length > 0;
  return (
    <Modal
      open
      title={`删除${label} ${name}？`}
      width={hasImpact ? 720 : 480}
      closable={!active}
      keyboard={!active}
      mask={{ closable: !active }}
      onCancel={onClose}
      footer={
        <>
          <Button disabled={active} onClick={onClose}>
            取消
          </Button>
          {preview.state === "ready" && (
            <Button type="primary" danger loading={active} onClick={submit}>
              {hasImpact ? "结束关联并删除" : "确定"}
            </Button>
          )}
          {preview.state === "blocked" && preview.reason === "children" && (
            <Button
              type="primary"
              onClick={() => {
                onClose();
                onViewChildren?.();
              }}
            >
              查看下级组织
            </Button>
          )}
          {preview.state === "error" && (
            <Button
              type="primary"
              onClick={() => {
                setPreview({ state: "loading" });
              }}
            >
              重新预览
            </Button>
          )}
        </>
      }
    >
      <p>
        {label}编码：{target.code}
      </p>
      {preview.state === "loading" && <Spin aria-label="正在检查删除影响" />}
      {preview.state === "error" && <Alert type="error" showIcon title={preview.message} />}
      {preview.state === "blocked" && (
        <Alert
          type="warning"
          showIcon
          title={
            preview.reason === "children"
              ? "该组织还有下级组织，请先处理下级组织。"
              : "存在你无权管理的关联，请联系完整管理员。"
          }
        />
      )}
      {preview.state === "ready" &&
        (hasImpact ? (
          <>
            <Alert
              type="warning"
              showIcon
              title={`将结束 ${preview.employments.length} 条任职（含 ${preview.employments.filter((row) => row.isPrimary).length} 条主岗）、${preview.assignments.length} 条责任任命${target.kind === "organization" ? `、${preview.delegations.length} 条应用委托` : ""}`}
              description="删除和结束关联均不可恢复。账号、其他任职和历史记录会保留，相关人员的角色和权限可能变化。"
            />
            <div style={{ maxHeight: "48vh", overflowY: "auto", overflowWrap: "anywhere" }}>
              <Impact {...preview} />
            </div>
          </>
        ) : (
          <p>删除后不可恢复。确认删除该{label}吗？</p>
        ))}
    </Modal>
  );
}
