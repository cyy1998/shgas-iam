import { confirmCredentialSaved } from "@admin/components/credentialConfirmation";
import { type CopyStatus, OneTimeCredential } from "@admin/components/OneTimeCredential";
import { type ClientSsoFormValues, parseClientSsoForm, readClientSsoForm } from "@admin/domain/client-sso-form";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import { useSingleFlight } from "@admin/hooks/useSingleFlight";
import {
  type ClientSsoDetail,
  ClientSsoMutationRejectedError,
  type ClientSsoSecret,
  getClientSsoDetail,
  revokeAllClientSsoSecrets,
  revokePreviousClientSsoSecret,
  rotateClientSsoSecret,
  selectClientSsoProtocol,
  setClientSsoEnabled,
} from "@admin/services/client-sso";
import {
  ClientSsoProtocol,
  OidcClientType,
  OidcScope,
  OidcTokenEndpointAuthMethod,
  SUBJECT_CLAIMS,
} from "@iam/contracts-core";
import {
  Alert,
  Button,
  Card,
  Form,
  Input,
  InputNumber,
  Modal,
  message,
  Select,
  Space,
  Spin,
  Switch,
  Typography,
} from "antd";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import styles from "../ClientSettings.module.less";
import { ClientSsoSecretPanel } from "./ClientSsoSecretPanel";
import { disabledBy, usesSsoSecret } from "./settingsHelpers";

export function ClientSsoSettings({
  clientCode,
  onDirtyChange,
  onSecretPendingChange,
}: {
  clientCode: string;
  onDirtyChange: (dirty: boolean) => void;
  onSecretPendingChange: (pending: boolean) => void;
}) {
  const [client, setClient] = useState<ClientSsoDetail>();
  const [error, setError] = useState(false);
  const [operationNotice, setOperationNotice] = useState<string>();
  const [dirty, setDirty] = useState(false);
  const dirtyFieldsRef = useRef<Set<keyof ClientSsoFormValues> | null>(null);
  if (dirtyFieldsRef.current === null) dirtyFieldsRef.current = new Set();
  const dirtyFields = dirtyFieldsRef.current;
  const { active: busy, tryAcquire } = useSingleFlight();
  const [refreshing, setRefreshing] = useState(false);
  const [secret, setSecret] = useState<{ issued: ClientSsoSecret; status: CopyStatus }>();
  const secretPending = Boolean(secret && secret.status !== "copied");
  const previousClientCodeRef = useRef(clientCode);
  const detailRequests = useRequestSequence();
  const mounted = useRef(false);
  const [form] = Form.useForm<ClientSsoFormValues>();
  const protocol = Form.useWatch("protocol", { form, preserve: true });
  const clientType = Form.useWatch("clientType", { form, preserve: true });
  const pkceRequired = Form.useWatch("pkceRequired", { form, preserve: true });
  const hasBackchannelLogoutUri = Form.useWatch(
    (values: ClientSsoFormValues) => Boolean(values.backchannelLogoutUri?.trim()),
    { form, preserve: true },
  );
  const refreshTokenEnabled = Form.useWatch("refreshTokenEnabled", { form, preserve: true });

  const refresh = useCallback(
    async (savedFields: (keyof ClientSsoFormValues)[] = []) => {
      if (!mounted.current) return;
      const request = detailRequests.start();
      setRefreshing(true);
      try {
        const value = await getClientSsoDetail(clientCode);
        if (!request.isCurrent()) return;
        setClient(value);
        for (const field of savedFields) dirtyFields.delete(field);
        setDirty(dirtyFields.size > 0);
        setError(false);
        const refreshed = readClientSsoForm(value.ssoConfig);
        for (const field of dirtyFields) delete refreshed[field];
        form.setFieldsValue(refreshed);
      } catch {
        if (request.isCurrent()) setError(true);
      } finally {
        if (request.isCurrent()) setRefreshing(false);
      }
    },
    [clientCode, detailRequests, dirtyFields, form],
  );
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
      detailRequests.invalidate();
    };
  }, [refresh, detailRequests]);

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  useLayoutEffect(() => onSecretPendingChange(secretPending), [secretPending, onSecretPendingChange]);
  useEffect(() => {
    if (previousClientCodeRef.current === clientCode) return;
    previousClientCodeRef.current = clientCode;
    setSecret(undefined);
  }, [clientCode]);

  async function run(
    operation: () => Promise<{ changed: boolean; issuedSecret?: ClientSsoSecret | null }>,
    savedFields: (keyof ClientSsoFormValues)[] = [],
  ) {
    if (refreshing || !mounted.current) return;
    const release = tryAcquire();
    if (!release) return;
    setOperationNotice(undefined);
    try {
      const result = await operation();
      if (!mounted.current) return;
      if (result.issuedSecret) setSecret({ issued: result.issuedSecret, status: "idle" });
      message.success(result.changed ? "已保存" : "无需修改");
      await refresh(savedFields);
    } catch (failure) {
      if (!mounted.current) return;
      setOperationNotice(
        failure instanceof ClientSsoMutationRejectedError
          ? failure.message
          : "操作未确认成功，可能已经生效。请刷新核对后再明确发起操作，不要自动重试。",
      );
      await refresh();
    } finally {
      release();
    }
  }

  function beforeSecretLoss(proceed: () => void) {
    if (secretPending) confirmCredentialSaved(proceed);
    else proceed();
  }

  function manualRefresh() {
    beforeSecretLoss(() => {
      setSecret(undefined);
      void refresh();
    });
  }

  function confirmRotation(overlapHours: number) {
    if (!client) return;
    const { current, previous } = client.ssoSecretState;
    Modal.confirm({
      title: `轮换应用 ${clientCode} 的 SSO Secret？`,
      content: (
        <Space orientation="vertical">
          {previous && (
            <Typography.Text type="danger">
              强制轮换会立即撤销旧密钥 {previous.credentialId}，仍使用它的应用将无法认证。
            </Typography.Text>
          )}
          {current && <span>当前密钥将在轮换后继续有效 {overlapHours} 小时。请在到期前更新应用配置。</span>}
          <span>新密钥只显示一次，请立即保存。</span>
        </Space>
      ),
      okText: previous ? "确认强制轮换" : "确认轮换",
      cancelText: "取消",
      okType: previous ? "danger" : "primary",
      onOk: () =>
        run(async () => ({
          changed: true,
          issuedSecret: await rotateClientSsoSecret({ clientCode, overlapHours, forceReplacePrevious: !!previous }),
        })),
    });
  }

  function confirmRevocation(all: boolean) {
    Modal.confirm({
      title: all ? "紧急撤销全部密钥？" : "提前撤销旧密钥？",
      content: all
        ? `应用 ${clientCode} 的全部 SSO 密钥将立即失效。重新签发并更新应用配置后才能恢复密钥认证。`
        : `应用 ${clientCode} 的旧密钥将立即失效。请确认所有实例都已使用当前密钥。`,
      okText: all ? "确认撤销全部" : "确认撤销旧密钥",
      cancelText: "取消",
      okType: "danger",
      onOk: () =>
        run(async () => {
          setSecret(undefined);
          if (all) return { changed: (await revokeAllClientSsoSecrets(clientCode)).revokedCount > 0 };
          return { changed: (await revokePreviousClientSsoSecret(clientCode)).revoked };
        }),
    });
  }

  function saveConfig() {
    const values = form.getFieldsValue();
    if (!values.protocol) {
      message.error("请选择 SSO 协议");
      return;
    }
    const parsed = parseClientSsoForm(values);
    if (!parsed.success) {
      message.error(parsed.error.issues[0]?.message ?? "配置无效");
      return;
    }
    const save = () =>
      run(
        () => selectClientSsoProtocol(clientCode, parsed.data),
        [
          "protocol",
          "clientType",
          "redirectUris",
          "postLogoutRedirectUris",
          "backchannelLogoutUri",
          "backchannelLogoutSessionRequired",
          "allowedScopes",
          "tokenEndpointAuthMethods",
          "pkceRequired",
          "callbackEndpoints",
          "validRedirectUrls",
          "subjectClaims",
          "refreshTokenEnabled",
          "refreshTokenAccessTtlSeconds",
          "refreshTokenTtlSeconds",
        ],
      );
    if (usesSsoSecret(parsed.data)) {
      beforeSecretLoss(save);
    } else {
      void save();
    }
  }

  if (!client && !error) return <Spin aria-label="加载应用" />;
  const draftHint = dirty ? "请先保存协议配置或放弃未保存的修改。" : undefined;
  const enabledHint = !client?.allowedActions.setEnabled
    ? "没有更改 SSO 启用状态的权限。"
    : client.ssoConfig === null
      ? "请先配置 SSO 协议。"
      : draftHint;
  const requestHint = refreshing ? "正在刷新 SSO 详情，请稍候。" : busy ? "正在处理 SSO 操作，请稍候。" : undefined;
  const requestId = requestHint ? "sso-request" : undefined;
  const blockedBy = requestId ?? (error ? "sso-load-error" : undefined);
  const configHint = !client?.allowedActions.selectProtocol ? "没有配置 SSO 协议的权限。" : undefined;
  const formHint = (busy ? requestHint : undefined) ?? (error ? "应用详情加载失败，请刷新后重试。" : configHint);
  const configId = formHint ? "sso-config-hint" : undefined;
  const removeHint = !configHint && !client?.ssoConfig ? "没有已保存的 SSO 配置可移除。" : undefined;
  return (
    <div className={styles["sso-layout"]}>
      {requestHint && (
        <div role="status" id={requestId} style={{ gridColumn: "1 / -1" }}>
          {requestHint}
        </div>
      )}
      {operationNotice && <Alert type="error" showIcon title={operationNotice} />}
      {error && (
        <Alert
          type="error"
          id="sso-load-error"
          title="应用详情加载失败"
          action={
            <Button loading={refreshing} {...disabledBy(requestId)} onClick={manualRefresh}>
              刷新
            </Button>
          }
        />
      )}
      {client && (
        <>
          <Card
            className={styles.panel}
            title="协议配置"
            size="small"
            extra={
              <Button
                type="text"
                size="small"
                aria-label="刷新详情"
                loading={refreshing}
                {...disabledBy(requestId)}
                onClick={manualRefresh}
              >
                刷新详情
              </Button>
            }
          >
            <Form
              form={form}
              layout="vertical"
              disabled={Boolean(formHint)}
              onValuesChange={(changed: Partial<ClientSsoFormValues>) => {
                for (const field of Object.keys(changed) as (keyof ClientSsoFormValues)[]) dirtyFields.add(field);
                if ("backchannelLogoutUri" in changed || "backchannelLogoutSessionRequired" in changed) {
                  dirtyFields.add("backchannelLogoutUri");
                  dirtyFields.add("backchannelLogoutSessionRequired");
                }
                if (changed.backchannelLogoutUri?.trim() === "") {
                  form.setFieldValue("backchannelLogoutSessionRequired", false);
                }
                setDirty(true);
              }}
            >
              <Form.Item name="protocol" label="SSO 协议" extra={formHint && <span id={configId}>{formHint}</span>}>
                <Select
                  placeholder="请选择 SSO 协议"
                  options={[
                    { value: ClientSsoProtocol.Oidc, label: "OIDC" },
                    {
                      value: ClientSsoProtocol.CustomSso,
                      label: "Custom SSO",
                    },
                  ]}
                />
              </Form.Item>
              {protocol === ClientSsoProtocol.Oidc && (
                <>
                  <Form.Item name="clientType" label="OIDC 客户端类型">
                    <Select
                      aria-describedby={configId}
                      options={[
                        {
                          value: OidcClientType.Public,
                          label: "Public（none + S256）",
                        },
                        {
                          value: OidcClientType.Confidential,
                          label: "Confidential（使用客户端 Secret）",
                        },
                      ]}
                    />
                  </Form.Item>
                  {clientType === OidcClientType.Confidential && (
                    <>
                      <Form.Item
                        name="tokenEndpointAuthMethods"
                        label="令牌端点认证方式"
                        extra={
                          formHint ??
                          "对于机密客户端，令牌端点默认同时接受 client_secret_basic 和 client_secret_post，方便直接接入 openid-client、oidc-client-ts 和 oauth2-proxy 等 OIDC 客户端。请至少选择一种认证方式。"
                        }
                      >
                        <Select
                          mode="multiple"
                          placeholder="至少选择一种认证方式"
                          options={[
                            {
                              value: OidcTokenEndpointAuthMethod.ClientSecretBasic,
                              label: "client_secret_basic（HTTP Basic）",
                            },
                            {
                              value: OidcTokenEndpointAuthMethod.ClientSecretPost,
                              label: "client_secret_post（表单凭据）",
                            },
                          ]}
                        />
                      </Form.Item>
                      <Form.Item
                        name="pkceRequired"
                        label="强制 PKCE（S256）"
                        valuePropName="checked"
                        extra={
                          formHint ??
                          "为防止授权码被盗用，默认强制使用 PKCE（RFC 9700）。仅当存量机密客户端默认不发送 PKCE 参数且暂时无法启用时，才关闭此项。常见情况包括 Spring Security oauth2-client 的默认配置和 oauth2-proxy 的旧版配置。"
                        }
                      >
                        <Switch />
                      </Form.Item>
                      {pkceRequired === false && (
                        <Alert
                          type="warning"
                          showIcon
                          title="关闭 PKCE 会降低授权码拦截防护能力，仅建议用于暂不支持 PKCE 的存量机密客户端。"
                        />
                      )}
                    </>
                  )}
                  <Form.Item name="redirectUris" label="登录Redirect URIs">
                    <Select mode="tags" open={false} suffix={null} aria-describedby={configId} />
                  </Form.Item>
                  <Form.Item name="postLogoutRedirectUris" label="登出Redirect URIs">
                    <Select mode="tags" open={false} suffix={null} aria-describedby={configId} />
                  </Form.Item>
                  <Form.Item
                    name="backchannelLogoutUri"
                    label="Back-Channel Logout 回调地址"
                    extra={
                      formHint ??
                      "可选。用户退出登录或管理员撤销会话时，IAM 会通过异步 POST 请求向此地址发送已签名的 logout+jwt 通知。"
                    }
                  >
                    <Input type="url" allowClear placeholder="https://app.example/logout" />
                  </Form.Item>
                  <Form.Item
                    name="backchannelLogoutSessionRequired"
                    label="要求携带会话标识 sid"
                    valuePropName="checked"
                    extra={
                      formHint ?? (!hasBackchannelLogoutUri ? "请先填写 Back-Channel Logout 回调地址。" : undefined)
                    }
                  >
                    <Switch disabled={hasBackchannelLogoutUri ? undefined : true} />
                  </Form.Item>
                  <Form.Item name="allowedScopes" label="披露 scope">
                    <Select
                      aria-describedby={configId}
                      mode="multiple"
                      options={Object.values(OidcScope).map((value) => ({
                        value,
                        label: value,
                      }))}
                    />
                  </Form.Item>
                </>
              )}
              {protocol === ClientSsoProtocol.CustomSso && (
                <>
                  <Form.Item name="callbackEndpoints" label="回调地址" required>
                    <Select mode="tags" open={false} suffix={null} aria-describedby={configId} />
                  </Form.Item>
                  <Form.Item name="validRedirectUrls" label="Redirect URIs">
                    <Select mode="tags" open={false} suffix={null} aria-describedby={configId} />
                  </Form.Item>
                  <Form.Item name="subjectClaims" label="主体披露字段">
                    <Select
                      aria-describedby={configId}
                      mode="multiple"
                      options={SUBJECT_CLAIMS.map((value) => ({
                        value,
                        label: value,
                      }))}
                    />
                  </Form.Item>
                </>
              )}
              {(protocol === ClientSsoProtocol.Oidc || protocol === ClientSsoProtocol.CustomSso) && (
                <div className={styles["refresh-token-section"]}>
                  <Form.Item
                    name="refreshTokenEnabled"
                    label="启用在线 Refresh Token"
                    valuePropName="checked"
                    extra={formHint ?? "仅在 IAM 根会话有效期内轮换续期，根会话退出或过期后自动失效。"}
                  >
                    <Switch />
                  </Form.Item>
                  {refreshTokenEnabled && (
                    <div className={styles["refresh-token-ttls"]}>
                      <Form.Item
                        name="refreshTokenAccessTtlSeconds"
                        label="Access Token 有效期（秒）"
                        extra={formHint ?? "留空使用服务端默认值，不得大于 Refresh Token 有效期。"}
                      >
                        <InputNumber
                          min={1}
                          max={315_360_000}
                          precision={0}
                          placeholder="留空使用默认值"
                          className={styles["ttl-input"]}
                        />
                      </Form.Item>
                      <Form.Item
                        name="refreshTokenTtlSeconds"
                        label="Refresh Token 有效期（秒）"
                        extra={formHint ?? "留空使用服务端默认值，实际期限受 IAM 根会话期限封顶。"}
                      >
                        <InputNumber
                          min={1}
                          max={315_360_000}
                          precision={0}
                          placeholder="留空使用默认值"
                          className={styles["ttl-input"]}
                        />
                      </Form.Item>
                    </div>
                  )}
                </div>
              )}
              <Space wrap className={styles["config-actions"]}>
                <Button type="primary" {...disabledBy(blockedBy ?? configId)} onClick={saveConfig}>
                  保存协议及配置
                </Button>
                <Button
                  {...disabledBy(blockedBy ?? (enabledHint ? "sso-enabled-hint" : undefined))}
                  onClick={() => {
                    const change = () => run(() => setClientSsoEnabled(clientCode, !client.ssoEnabled));
                    if (!client.ssoEnabled && usesSsoSecret(client.ssoConfig)) beforeSecretLoss(change);
                    else void change();
                  }}
                >
                  {client.ssoEnabled ? "停用 SSO" : "启用 SSO"}
                </Button>
                <Button
                  danger
                  {...disabledBy(blockedBy ?? configId ?? (removeHint ? "sso-remove-hint" : undefined))}
                  onClick={() => {
                    Modal.confirm({
                      title: "移除 SSO 配置？",
                      content: "将删除已保存的协议配置并关闭 SSO，当前未保存的修改也会丢弃。再次使用时需要重新配置。",
                      okText: "移除配置",
                      cancelText: "取消",
                      okType: "danger",
                      onOk: () =>
                        run(
                          () => selectClientSsoProtocol(clientCode, null),
                          Object.keys(form.getFieldsValue(true)) as (keyof ClientSsoFormValues)[],
                        ),
                    });
                  }}
                >
                  移除 SSO 配置
                </Button>
              </Space>
              {!blockedBy && enabledHint && (
                <div id="sso-enabled-hint">
                  <Typography.Text type="secondary">{enabledHint}</Typography.Text>
                </div>
              )}
              {!blockedBy && removeHint && (
                <div id="sso-remove-hint">
                  <Typography.Text type="secondary">{removeHint}</Typography.Text>
                </div>
              )}
            </Form>
          </Card>
          <ClientSsoSecretPanel
            client={client}
            blockedBy={blockedBy}
            draftHint={draftHint}
            onRotate={(hours) => beforeSecretLoss(() => confirmRotation(hours))}
            onRevoke={(all) => beforeSecretLoss(() => confirmRevocation(all))}
          >
            {secret && (
              <>
                <OneTimeCredential
                  kind="secret"
                  value={secret.issued.secret}
                  status={secret.status}
                  onStatusChange={(status) =>
                    setSecret((current) => (current?.issued === secret.issued ? { ...current, status } : current))
                  }
                  onDismiss={() => setSecret((current) => (current?.issued === secret.issued ? undefined : current))}
                />
                {client.ssoSecretState.current?.credentialId !== secret.issued.credentialId && (
                  <Typography.Text type="secondary">
                    本次签发的凭据编号（仅用于标识，非 Secret 明文） <span>{secret.issued.credentialId}</span>
                  </Typography.Text>
                )}
              </>
            )}
          </ClientSsoSecretPanel>
        </>
      )}
    </div>
  );
}
