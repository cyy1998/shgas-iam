import type { ClientAdmissionPreview } from "@admin/services/client-admission";
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  ExperimentOutlined,
  InfoCircleOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import { Alert, Button, Card, Select, Space, Typography } from "antd";
import { useId } from "react";
import { type UserOption, useClientAdmissionController } from "../hooks/useClientAdmissionController";
import { ClientAdmissionConditionEditor } from "./ClientAdmissionConditionEditor";
import styles from "./ClientAdmissionSettings.module.less";

const previewPresentation = {
  match: { label: "匹配", icon: CheckCircleOutlined },
  "no-match": { label: "不匹配", icon: CloseCircleOutlined },
  unavailable: { label: "暂时无法判断", icon: InfoCircleOutlined },
} satisfies Record<ClientAdmissionPreview, { label: string; icon: typeof CheckCircleOutlined }>;

function PreviewResult({ result }: { result: ClientAdmissionPreview }) {
  const { label, icon: Icon } = previewPresentation[result];
  return (
    <div className={styles["preview-result"]} data-result={result}>
      <Icon aria-hidden="true" />
      {label}
    </div>
  );
}

const invalidConditionNotice = "条件无效。请检查值的类型、长度、数量及分组层数。";

export function ClientAdmissionSettings({
  clientCode,
  onDirtyChange,
}: {
  clientCode: string;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const userInputId = useId();
  const {
    policy,
    allowedActions,
    loadFailed,
    draft,
    userScope,
    typesError,
    reloadTypes,
    busy,
    result,
    operationNotice,
    invalidCondition,
    issue,
    hasValidFilter,
    dirty,
    userSearch: { selectedUser, options, searchKeyword, searching, findUsers, selectUser },
    changeDraft,
    save,
    setEnabled,
    preview,
    reload,
  } = useClientAdmissionController({ clientCode, onDirtyChange });

  const conditionStatus = dirty ? "有未保存的更改" : policy?.filter ? "条件已保存" : "尚未保存条件";
  const enableHintId = useId();
  const saveHintId = useId();
  const statusId = useId();
  const conditionId = useId();
  const previewHintId = useId();
  const busyId = useId();
  const enableHint = !allowedActions?.setEnabled
    ? "没有更改准入策略状态的权限。"
    : dirty
      ? "保存条件后可更改策略状态。"
      : policy && !policy.enabled && policy.filter === null
        ? "先保存有效条件，再开启策略。"
        : undefined;
  const invalidHint = invalidCondition
    ? invalidConditionNotice
    : !hasValidFilter
      ? "请填写完整且有效的条件。"
      : undefined;
  const saveHint = !allowedActions?.save ? "没有保存准入条件的权限。" : undefined;
  const previewHint = !allowedActions?.preview
    ? "没有试算准入策略的权限。"
    : !selectedUser
      ? "请先选择试算用户。"
      : undefined;
  const pending = busy ? busyId : undefined;
  const conditionError = invalidHint ? conditionId : undefined;
  const editReason = pending ?? (!allowedActions?.save && !allowedActions?.preview ? saveHintId : undefined);
  const saveReason = pending ?? (saveHint ? saveHintId : conditionError) ?? (!dirty ? statusId : undefined);
  const previewReason = pending ?? (previewHint ? previewHintId : conditionError);

  return (
    <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
      {busy && (
        <Typography.Text id={busyId} role="status">
          正在处理准入策略，请稍候。
        </Typography.Text>
      )}
      {operationNotice && (
        <Alert
          type="error"
          showIcon
          title={operationNotice}
          action={
            loadFailed ? undefined : (
              <Button disabled={busy} aria-describedby={pending} onClick={() => void reload()}>
                重新加载
              </Button>
            )
          }
        />
      )}
      {loadFailed ? (
        <Alert
          type="error"
          showIcon
          title="无法加载应用准入策略"
          action={
            <Button disabled={busy} aria-describedby={pending} onClick={() => void reload()}>
              重新加载
            </Button>
          }
        />
      ) : (
        <Card loading={!policy} className={styles.workspace}>
          {policy && (
            <>
              <header className={styles["policy-header"]} data-enabled={policy.enabled}>
                <div className={styles["policy-title"]}>
                  <span className={styles["policy-icon"]} aria-hidden="true">
                    <SafetyCertificateOutlined />
                  </span>
                  <div>
                    <div className={styles["policy-heading"]}>
                      <h2>应用准入策略</h2>
                      <span className={styles["policy-state"]}>状态：{policy.enabled ? "已开启" : "已关闭"}</span>
                    </div>
                    <p className={styles.description}>
                      {policy.enabled ? "满足条件的用户才可获得新的应用登录授权。" : "应用登录按原流程处理。"}
                    </p>
                  </div>
                </div>
                <div className={styles["policy-action"]}>
                  <Button
                    disabled={busy || Boolean(enableHint)}
                    aria-describedby={pending ?? (enableHint ? enableHintId : undefined)}
                    onClick={() => void setEnabled(!policy.enabled)}
                  >
                    {policy.enabled ? "关闭准入策略" : "开启准入策略"}
                  </Button>
                  {!busy && enableHint && (
                    <Typography.Text id={enableHintId} type="secondary">
                      {enableHint}
                    </Typography.Text>
                  )}
                </div>
              </header>
              <div className={styles.columns}>
                <section className={styles["editor-panel"]} aria-label="准入条件" aria-describedby={editReason}>
                  <h3>准入条件</h3>
                  {typesError && (
                    <Button type="link" onClick={() => void reloadTypes()}>
                      责任类型加载失败，重试
                    </Button>
                  )}
                  <ClientAdmissionConditionEditor
                    clientCode={clientCode}
                    scope={userScope}
                    draft={draft}
                    issue={issue && { ...issue, id: conditionId }}
                    disabled={Boolean(editReason)}
                    onChange={changeDraft}
                  />
                  {invalidCondition && (
                    <Alert type="error" showIcon title={<span id={conditionId}>{invalidHint}</span>} />
                  )}
                  <div className={styles["editor-actions"]}>
                    <span id={statusId} className={styles["editor-status"]} data-dirty={dirty} aria-live="polite">
                      {conditionStatus}
                    </span>
                    <Button
                      type="primary"
                      icon={<SaveOutlined aria-hidden="true" />}
                      disabled={Boolean(saveReason)}
                      aria-describedby={saveReason}
                      onClick={() => void save()}
                    >
                      保存条件
                    </Button>
                    {!busy && saveHint && (
                      <Typography.Text id={saveHintId} type="secondary">
                        {saveHint}
                      </Typography.Text>
                    )}
                    {!issue && !invalidCondition && invalidHint && (
                      <Typography.Text id={conditionId} type="secondary">
                        {invalidHint}
                      </Typography.Text>
                    )}
                  </div>
                </section>
                <section className={styles["preview-panel"]}>
                  <div className={styles["preview-heading"]}>
                    <ExperimentOutlined aria-hidden="true" />
                    <h3>策略试算</h3>
                  </div>
                  <p className={styles.description}>使用当前编辑的条件检查一名用户是否匹配。</p>
                  <div className={styles["preview-form"]}>
                    <div className={styles.field}>
                      <label htmlFor={userInputId}>试算用户</label>
                      <Select<UserOption, UserOption>
                        id={userInputId}
                        aria-label="试算用户"
                        labelInValue
                        showSearch={{ filterOption: false, onSearch: findUsers }}
                        placeholder="按账号或姓名搜索"
                        allowClear
                        loading={searching}
                        notFoundContent={searching ? "搜索中…" : searchKeyword ? "没有匹配的用户" : "请输入账号或姓名"}
                        options={options}
                        value={selectedUser}
                        disabled={busy || !allowedActions?.preview}
                        aria-describedby={pending ?? (!allowedActions?.preview ? previewHintId : undefined)}
                        onChange={selectUser}
                      />
                    </div>
                    <Button
                      aria-label="试算"
                      icon={<SearchOutlined aria-hidden="true" />}
                      disabled={Boolean(previewReason)}
                      aria-describedby={previewReason}
                      onClick={() => void preview()}
                    >
                      试算
                    </Button>
                    {!busy && previewHint && (
                      <Typography.Text id={previewHintId} type="secondary">
                        {previewHint}
                      </Typography.Text>
                    )}
                  </div>
                  <div role="status">{result && <PreviewResult result={result} />}</div>
                </section>
              </div>
            </>
          )}
        </Card>
      )}
    </Space>
  );
}
