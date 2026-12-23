import { type ClientDetailVo, deleteClient, updateClient, updateClientStatus } from "@admin/services/client";
import { ClientStatus, getClientStatusOptions } from "@iam/contracts-core";
import { Button, Card, Form, Input, message, Select, Space, Typography } from "antd";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import styles from "../ClientSettings.module.less";
import { confirmClientSettingAction } from "./settingsHelpers";

export type ClientRefreshState = "idle" | "refreshing" | "error" | "retrying";

type Props = {
  client: ClientDetailVo;
  refreshState: ClientRefreshState;
  onDirtyChange: (dirty: boolean) => void;
  onMutated: () => Promise<void>;
  onDeleted: () => void;
};

type BasicFormValues = {
  clientName: string;
  url?: string;
  description?: string;
};
type ActiveAction = "basic" | "secret" | "status" | "delete" | null;

function hasBasicChanges(values: BasicFormValues, client: ClientDetailVo) {
  return (
    values.clientName !== client.clientName ||
    (values.url || null) !== (client.url || null) ||
    (values.description || null) !== (client.description || null)
  );
}

export default function BasicSettings({ client, refreshState, onDirtyChange, onMutated, onDeleted }: Props) {
  const [form] = Form.useForm<BasicFormValues>();
  const [secretForm] = Form.useForm<{ clientSecret: string }>();
  const [secretDirty, setSecretDirty] = useState(false);
  const [pendingStatus, setPendingStatus] = useState<ClientStatus | null>(null);
  const [formDirty, setFormDirty] = useState(false);
  const [activeAction, setActiveAction] = useState<ActiveAction>(null);
  const actionInFlight = useRef<ActiveAction>(null);
  const confirmedAction = useRef<ActiveAction>(null);
  const mutationsDisabled = refreshState !== "idle";
  const status = pendingStatus ?? client.status;
  const statusDirty = pendingStatus !== null && pendingStatus !== client.status;

  const syncClient = useEffectEvent((client: ClientDetailVo) => {
    if (!formDirty || confirmedAction.current === "basic") {
      form.setFieldsValue({
        clientName: client.clientName,
        url: client.url ?? "",
        description: client.description ?? "",
      });
      setFormDirty(false);
    } else {
      setFormDirty(hasBasicChanges(form.getFieldsValue(true), client));
    }
    if (!secretDirty || confirmedAction.current === "secret") {
      secretForm.setFieldsValue({ clientSecret: client.clientSecret });
      setSecretDirty(false);
    } else {
      setSecretDirty(secretForm.getFieldValue("clientSecret") !== client.clientSecret);
    }
    if (confirmedAction.current === "status" || pendingStatus === client.status) setPendingStatus(null);
    confirmedAction.current = null;
  });
  useEffect(() => syncClient(client), [client]);

  useEffect(
    () => () => {
      actionInFlight.current = null;
    },
    [],
  );

  useEffect(() => {
    onDirtyChange(formDirty || secretDirty || statusDirty);
  }, [formDirty, secretDirty, onDirtyChange, statusDirty]);

  async function runAction(action: NonNullable<ActiveAction>, operation: () => Promise<void>) {
    if (mutationsDisabled || actionInFlight.current) return;
    actionInFlight.current = action;
    setActiveAction(action);
    try {
      await operation();
    } catch (error) {
      message.error(error instanceof Error ? error.message : "操作失败");
    } finally {
      if (actionInFlight.current === action) {
        actionInFlight.current = null;
        setActiveAction(null);
      }
    }
  }

  async function refreshAfterWrite(action: "basic" | "secret" | "status", changed: boolean, notice: string) {
    if (actionInFlight.current !== action) return;
    confirmedAction.current = action;
    if (changed) message.success(notice);
    else message.info("无需修改");
    await onMutated();
  }

  const busyHint =
    refreshState === "error"
      ? "应用详情刷新失败，请重新加载详情。"
      : mutationsDisabled
        ? "正在刷新应用详情，请稍候。"
        : activeAction
          ? "正在处理应用更改，请稍候。"
          : undefined;
  const busyId = busyHint ? "client-operation" : undefined;
  const disabled = mutationsDisabled || activeAction !== null;
  const actionDisabled = (action: NonNullable<ActiveAction>) =>
    mutationsDisabled || (activeAction !== null && activeAction !== action);
  const profileHint = formDirty ? "请先保存或还原应用资料。" : undefined;
  const statusHint =
    profileHint ?? (secretDirty ? "请先保存或还原内部 API 凭据。" : !statusDirty ? "全局状态未变更。" : undefined);

  return (
    <div className={styles["basic-layout"]}>
      <Card title="应用资料" size="small" className={styles.panel}>
        {busyHint && (
          <div role="status" id={busyId}>
            {busyHint}
          </div>
        )}
        <Form<BasicFormValues>
          form={form}
          layout="vertical"
          disabled={disabled}
          aria-describedby={busyId}
          onValuesChange={(_, values) => setFormDirty(hasBasicChanges(values, client))}
          onFinish={(values) =>
            runAction("basic", async () => {
              const outcome = await updateClient(client.clientCode, {
                clientName: values.clientName,
                url: values.url || null,
                description: values.description || null,
                extAttributes: {},
              });
              await refreshAfterWrite("basic", outcome.changed, "基础信息已保存");
            })
          }
        >
          <Form.Item name="clientName" label="应用名称" rules={[{ required: true, message: "请输入应用名称" }]}>
            <Input aria-describedby={busyId} />
          </Form.Item>
          <Form.Item name="url" label="访问地址">
            <Input aria-describedby={busyId} />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea rows={3} aria-describedby={busyId} />
          </Form.Item>
          <Button
            type="primary"
            htmlType="submit"
            loading={activeAction === "basic"}
            disabled={actionDisabled("basic")}
            aria-describedby={busyId}
          >
            保存基础信息
          </Button>
        </Form>
      </Card>

      <Card title="内部 API 凭据" size="small" className={styles.panel}>
        <Form
          form={secretForm}
          layout="vertical"
          disabled={disabled}
          aria-describedby={busyId}
          onValuesChange={(_, values) => setSecretDirty(values.clientSecret !== client.clientSecret)}
          onFinish={({ clientSecret }) => {
            if (formDirty) return;
            return runAction("secret", async () => {
              const outcome = await updateClient(client.clientCode, {
                clientSecret,
              });
              await refreshAfterWrite("secret", outcome.changed, "内部 API 凭据已保存");
            });
          }}
        >
          <Form.Item
            name="clientSecret"
            label="通用应用密钥"
            extra={`仅用于内部 API 访问。修改此项不会轮换 SSO Secret。${busyHint ?? ""}`}
            rules={[{ required: true, message: "请输入应用密钥" }]}
          >
            <Input.Password />
          </Form.Item>
          <Button
            htmlType="submit"
            loading={activeAction === "secret"}
            disabled={formDirty || actionDisabled("secret")}
            aria-describedby={busyId ?? (profileHint ? "client-profile-draft" : undefined)}
          >
            保存内部 API 凭据
          </Button>
          {!busyHint && profileHint && (
            <div id="client-profile-draft">
              <Typography.Text type="secondary">{profileHint}</Typography.Text>
            </div>
          )}
        </Form>
      </Card>
      <Card title="全局状态" size="small" className={styles["setting-row"]}>
        <Space wrap>
          <Select
            aria-label="全局状态"
            disabled={disabled}
            aria-describedby={busyId}
            value={status}
            style={{ width: 180 }}
            options={getClientStatusOptions().map((option) => ({
              label: option.label,
              value: option.value,
            }))}
            onChange={(value) => setPendingStatus(value === client.status ? null : value)}
          />
          <Button
            disabled={formDirty || secretDirty || !statusDirty || actionDisabled("status")}
            aria-describedby={busyId ?? (statusHint ? "client-status-hint" : undefined)}
            loading={activeAction === "status"}
            onClick={() =>
              runAction("status", async () => {
                if (
                  status === ClientStatus.Disable &&
                  !(await confirmClientSettingAction(
                    "更新应用全局状态？",
                    "协议配置与启用意图会保留，已有会话不会因此终止。",
                  ))
                )
                  return;
                if (actionInFlight.current !== "status") return;
                const outcome = await updateClientStatus(client.clientCode, status);
                await refreshAfterWrite("status", outcome.changed, "全局状态已更新");
              })
            }
          >
            更新全局状态
          </Button>
          {!busyHint && statusHint && (
            <Typography.Text id="client-status-hint" type="secondary">
              {statusHint}
            </Typography.Text>
          )}
        </Space>
      </Card>

      <Card title="删除应用" size="small" className={styles["setting-row"]}>
        <div className={styles["danger-content"]}>
          <Typography.Text type="secondary">
            请先处理角色分配并删除此应用下的全部角色，暂停或停用的角色也会阻止删除。
            删除应用是软删除，会终止此应用的会话，但不要求先移除协议配置。
          </Typography.Text>
          <Button
            danger
            loading={activeAction === "delete"}
            disabled={actionDisabled("delete")}
            aria-describedby={busyId}
            onClick={() =>
              runAction("delete", async () => {
                const confirmed = await confirmClientSettingAction(
                  `删除应用 ${client.clientName}？`,
                  "删除后将返回应用列表，该操作不会物理删除历史记录。",
                  "danger",
                );
                if (!confirmed || actionInFlight.current !== "delete") return;
                await deleteClient(client.clientCode);
                if (actionInFlight.current !== "delete") return;
                message.success("已删除");
                onDeleted();
              })
            }
          >
            删除应用
          </Button>
        </div>
      </Card>
    </div>
  );
}
