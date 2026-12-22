import type { ClientSsoDetail } from "@admin/services/client-sso";
import { Alert, Button, Card, Flex, InputNumber, Space, Typography } from "antd";
import { type ReactNode, useState } from "react";
import styles from "../ClientSettings.module.less";
import { disabledBy, usesSsoSecret } from "./settingsHelpers";

type Props = {
  client: ClientSsoDetail;
  blockedBy?: string;
  draftHint?: string;
  onRotate: (hours: number) => void;
  onRevoke: (all: boolean) => void;
  children?: ReactNode;
};

type Credential = NonNullable<ClientSsoDetail["ssoSecretState"]["current" | "previous"]>;

function CredentialSlot({ credential }: { credential: Credential }) {
  const previous = "expiresAt" in credential;
  const name = previous ? "旧凭据" : "当前凭据";
  return (
    <section aria-label={name}>
      <Flex vertical gap={4}>
        <Typography.Text strong>
          {name}
          {previous && "（重叠期内）"}
        </Typography.Text>
        <Typography.Text type="secondary">凭据编号（仅用于标识，非 Secret 明文）</Typography.Text>
        <span style={{ overflowWrap: "anywhere" }}>{credential.credentialId}</span>
        <span>签发时间 {new Date(credential.createdAt).toLocaleString()}</span>
        {previous && (
          <>
            <span>到期时间 {new Date(credential.expiresAt).toLocaleString()}</span>
            <Typography.Text type="secondary">
              {credential.lastUsedAt
                ? `最近调用 ${new Date(credential.lastUsedAt).toLocaleString()}`
                : "尚未观测到旧密钥调用"}
            </Typography.Text>
          </>
        )}
      </Flex>
    </section>
  );
}

export function ClientSsoSecretPanel({ client, blockedBy, draftHint, onRotate, onRevoke, children }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [hours, setHours] = useState<number | null>(24);
  const { current, previous } = client.ssoSecretState;
  const { ssoConfig, allowedActions } = client;
  const unusedReason = usesSsoSecret(ssoConfig)
    ? undefined
    : ssoConfig
      ? "OIDC Public 不使用 SSO Secret。"
      : "尚未配置 SSO 协议，当前不使用 SSO Secret。";
  const hasSecrets = Boolean(current || previous);
  const collapsible = Boolean(unusedReason) && !hasSecrets && !children;
  const invalidHours = hours === null || !Number.isInteger(hours) || hours < 1 || hours > 168;
  const rotationHint = !allowedActions.rotateSecret ? "没有轮换 SSO Secret 的权限。" : draftHint;
  const hoursHint = rotationHint ?? (invalidHours ? "请输入 1 到 168 之间的整数。" : undefined);
  const hoursHintId = blockedBy ?? (hoursHint ? "sso-hours-hint" : undefined);
  const previousHint = !allowedActions.revokePreviousSecret
    ? "没有提前撤销旧密钥的权限。"
    : !previous
      ? "没有重叠期内的旧密钥可撤销。"
      : undefined;
  const allHint = !allowedActions.revokeAllSecrets
    ? "没有撤销全部密钥的权限。"
    : !hasSecrets
      ? "没有有效的 SSO 密钥可撤销。"
      : undefined;

  return (
    <Card title="SSO Secret" size="small" className={styles["secret-panel"]}>
      <Flex vertical gap={16}>
        {children}
        {unusedReason &&
          (collapsible ? (
            <Flex vertical align="start" gap={8}>
              <Typography.Text type="secondary">{unusedReason}暂无有效密钥。</Typography.Text>
              <Button
                size="small"
                aria-expanded={expanded}
                aria-controls="sso-secret-actions"
                onClick={() => setExpanded(!expanded)}
              >
                管理 SSO Secret
              </Button>
            </Flex>
          ) : (
            <Alert
              showIcon
              type="warning"
              title={unusedReason}
              description="切换协议不会自动撤销已有密钥。请核对凭据编号与使用情况后再决定是否撤销。"
            />
          ))}
        {current && <CredentialSlot credential={current} />}
        {!current && !children && !unusedReason && (
          <Typography.Text type="secondary">{previous ? "暂无当前密钥" : "暂无有效密钥"}</Typography.Text>
        )}
        {previous && <CredentialSlot credential={previous} />}
        {hasSecrets && (
          <Typography.Text type="secondary">
            {current ? "已配置 SSO Secret。" : "仅旧密钥仍在重叠期内。"}明文仅在签发或轮换时显示一次，遗忘请轮换。
          </Typography.Text>
        )}
        <div id="sso-secret-actions" hidden={collapsible && !expanded}>
          <Flex vertical gap={8}>
            <Space wrap>
              <label htmlFor="sso-overlap-hours">重叠期（小时）</label>
              <InputNumber
                id="sso-overlap-hours"
                min={1}
                max={168}
                value={hours}
                onChange={setHours}
                disabled={Boolean(blockedBy || rotationHint)}
                aria-describedby={hoursHintId}
                status={invalidHours ? "error" : undefined}
              />
              <Button {...disabledBy(hoursHintId)} onClick={() => hours !== null && onRotate(hours)}>
                轮换 SSO Secret
              </Button>
            </Space>
            {!blockedBy && hoursHint && (
              <Typography.Text id="sso-hours-hint" type="secondary">
                {hoursHint}
              </Typography.Text>
            )}
            <Space wrap>
              <Button
                danger
                {...disabledBy(blockedBy ?? (previousHint ? "sso-previous-hint" : undefined))}
                onClick={() => onRevoke(false)}
              >
                提前撤销旧密钥
              </Button>
              <Button
                danger
                {...disabledBy(blockedBy ?? (allHint ? "sso-all-hint" : undefined))}
                onClick={() => onRevoke(true)}
              >
                紧急撤销全部密钥
              </Button>
            </Space>
            {!blockedBy && previousHint && (
              <Typography.Text id="sso-previous-hint" type="secondary">
                {previousHint}
              </Typography.Text>
            )}
            {!blockedBy && allHint && (
              <Typography.Text id="sso-all-hint" type="secondary">
                {allHint}
              </Typography.Text>
            )}
          </Flex>
        </div>
      </Flex>
    </Card>
  );
}
