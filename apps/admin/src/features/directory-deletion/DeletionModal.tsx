import { delegationManualLabels, delegationPeriodLabels } from "@admin/domain/delegation";
import { useSingleFlight } from "@admin/hooks/useSingleFlight";
import {
  confirmDeletion,
  type DeletionPreview,
  type DeletionTarget,
  deletionFailure,
  previewDeletion,
} from "@admin/services/directory-deletion";
import { EmploymentStatus, OrganizationResponsibilityAssignmentStatus } from "@iam/contracts-core";
import { observeDelegations } from "@iam/contracts-core/delegation";
import { Alert, Button, Modal, message, Spin } from "antd";
import { useEffect, useState } from "react";

type Ready = Extract<DeletionPreview, { state: "ready" }>;
type Props = {
  target: DeletionTarget;
  onClose: () => void;
  onInvalidated: () => void | Promise<void>;
  onViewChildren?: () => void;
};

function impactCounts({ employments, assignments, delegations }: Ready) {
  const parts = [];
  if (employments.length) {
    const primary = employments.filter((row) => row.isPrimary).length;
    parts.push(`${employments.length} 条任职${primary ? `（含 ${primary} 条主岗）` : ""}`);
  }
  if (assignments.length) parts.push(`${assignments.length} 条责任任命`);
  if (delegations.length) parts.push(`${delegations.length} 条应用委托`);
  return parts.join("、");
}

function Impact({ employments, assignments, delegations }: Ready) {
  const [observedAt] = useState(Date.now);
  const { rows } = observeDelegations(delegations, "all", observedAt);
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
          <p>以下是预览时的状态。暂停、尚未开始或已自然到期的委托也会结束。</p>
          <ul>
            {rows.map((row) => (
              <li key={row.id}>
                {row.clientName}（{row.clientCode}） · {row.delegatorName}（{row.delegator}） → {row.delegateeName}（
                {row.delegatee}） · {delegationManualLabels[row.state.manual]} ·{" "}
                {row.state.active ? "生效中" : delegationPeriodLabels[row.state.period]} ·{" "}
                {new Date(row.startTime).toLocaleString()} 至 {new Date(row.endTime).toLocaleString()}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

export default function DeletionModal({ target, onClose, onInvalidated, onViewChildren }: Props) {
  const [preview, setPreview] = useState<DeletionPreview | { state: "loading" } | ReturnType<typeof deletionFailure>>({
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
        if (current) setPreview(deletionFailure(err, "preview"));
      },
    );
    return () => {
      current = false;
    };
  }, [target, preview.state]);

  async function refreshList() {
    onClose();
    try {
      await onInvalidated();
    } catch {
      message.warning("列表刷新失败，请重新加载。");
    }
  }

  async function submit() {
    if (preview.state !== "ready") return;
    const release = tryAcquire();
    if (!release) return;
    try {
      await confirmDeletion(preview.target, preview.version);
      message.success(counts ? `已删除${label}，已结束 ${counts}` : "已删除");
      await refreshList();
    } catch (err) {
      setPreview(deletionFailure(err, "confirm"));
    } finally {
      release();
    }
  }

  const label = target.kind === "organization" ? "组织" : "岗位";
  const name = "target" in preview ? preview.target.name : target.name;
  const counts = preview.state === "ready" ? impactCounts(preview) : "";
  return (
    <Modal
      open
      title={`删除${label} ${name}？`}
      width={counts ? 720 : 480}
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
              {counts ? "结束关联并删除" : "确定"}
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
          {preview.state === "invalidated" && (
            <Button type="primary" onClick={refreshList}>
              刷新列表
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
        {label}编码：{"target" in preview ? preview.target.code : target.code}
      </p>
      {preview.state === "loading" && <Spin aria-label="正在检查删除影响" />}
      {(preview.state === "error" || preview.state === "invalidated") && (
        <Alert type="error" showIcon title={preview.message} />
      )}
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
        (counts ? (
          <>
            <Alert
              type="warning"
              showIcon
              title={`将结束 ${counts}`}
              description={
                <>
                  {preview.includesOwnEmployment && (
                    <p>
                      <strong>你本人的任职也会结束，可能失去管理权限。请确认还有其他管理员可以接手。</strong>
                    </p>
                  )}
                  删除和结束关联均不可恢复。账号、其他任职和历史记录会保留，相关人员的角色和权限可能变化。
                </>
              }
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
