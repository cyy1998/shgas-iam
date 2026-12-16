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
import { copyTextToClipboard } from "@admin/utils/clipboard";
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
  Tooltip,
  Typography,
} from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import styles from "../ClientSettings.module.less";

export function ClientSsoSettings({
  clientCode,
  onDirtyChange,
}: {
  clientCode: string;
  onDirtyChange: (dirty: boolean) => void;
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
  const [secret, setSecret] = useState<ClientSsoSecret>();
  const previousClientCodeRef = useRef(clientCode);
  const [overlapHours, setOverlapHours] = useState<number | null>(24);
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
      if (result.issuedSecret) setSecret(result.issuedSecret);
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

  function manualRefresh() {
    setSecret(undefined);
    void refresh();
  }

  function confirmRotation() {
    if (!client || overlapHours === null) return;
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
    void run(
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
  }

  if (!client && !error) return <Spin aria-label="加载应用" />;
  const draftHint = dirty ? "请先保存协议配置或放弃未保存的修改。" : undefined;
  const enabledHint = !client?.allowedActions.setEnabled
    ? "没有更改 SSO 启用状态的权限。"
    : client.ssoConfig === null
      ? "请先配置 SSO 协议。"
      : draftHint;
  const rotateHint = !client?.allowedActions.rotateSecret ? "没有轮换 SSO Secret 的权限。" : draftHint;
  const current = client?.ssoSecretState.current;
  const previous = client?.ssoSecretState.previous;
  const invalidHours =
    overlapHours === null || !Number.isInteger(overlapHours) || overlapHours < 1 || overlapHours > 168;
  const actionsDisabled = busy || error || refreshing;
  return (
    <div className={styles["sso-layout"]}>
      {operationNotice && <Alert type="error" showIcon title={operationNotice} />}
      {error && (
        <Alert
          type="error"
          title="应用详情加载失败"
          action={
            <Button loading={refreshing} disabled={busy || refreshing} onClick={manualRefresh}>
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
                disabled={busy || refreshing}
                onClick={manualRefresh}
              >
                刷新详情
              </Button>
            }
          >
            <Form
              form={form}
              layout="vertical"
              disabled={busy || error || !client.allowedActions.selectProtocol}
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
              <Form.Item name="protocol" label="SSO 协议">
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
                        extra="对于机密客户端，令牌端点默认同时接受 client_secret_basic 和 client_secret_post，方便直接接入 openid-client、oidc-client-ts 和 oauth2-proxy 等 OIDC 客户端。请至少选择一种认证方式。"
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
                        extra="为防止授权码被盗用，默认强制使用 PKCE（RFC 9700）。仅当存量机密客户端默认不发送 PKCE 参数且暂时无法启用时，才关闭此项。常见情况包括 Spring Security oauth2-client 的默认配置和 oauth2-proxy 的旧版配置。"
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
                    <Select mode="tags" open={false} suffixIcon={null} />
                  </Form.Item>
                  <Form.Item name="postLogoutRedirectUris" label="登出Redirect URIs">
                    <Select mode="tags" open={false} suffixIcon={null} />
                  </Form.Item>
                  <Form.Item
                    name="backchannelLogoutUri"
                    label="Back-Channel Logout 回调地址"
                    extra="可选。用户退出登录或管理员撤销会话时，IAM 会通过异步 POST 请求向此地址发送已签名的 logout+jwt 通知。"
                  >
                    <Input type="url" allowClear placeholder="https://app.example/logout" />
                  </Form.Item>
                  <Form.Item
                    name="backchannelLogoutSessionRequired"
                    label="要求携带会话标识 sid"
                    valuePropName="checked"
                  >
                    <Switch disabled={hasBackchannelLogoutUri ? undefined : true} />
                  </Form.Item>
                  <Form.Item name="allowedScopes" label="披露 scope">
                    <Select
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
                    <Select mode="tags" open={false} suffixIcon={null} />
                  </Form.Item>
                  <Form.Item name="validRedirectUrls" label="Redirect URIs">
                    <Select mode="tags" open={false} suffixIcon={null} />
                  </Form.Item>
                  <Form.Item name="subjectClaims" label="主体披露字段">
                    <Select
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
                    extra="仅在 IAM 根会话有效期内轮换续期，根会话退出或过期后自动失效。"
                  >
                    <Switch />
                  </Form.Item>
                  {refreshTokenEnabled && (
                    <div className={styles["refresh-token-ttls"]}>
                      <Form.Item
                        name="refreshTokenAccessTtlSeconds"
                        label="Access Token 有效期（秒）"
                        extra="留空使用服务端默认值，不得大于 Refresh Token 有效期。"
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
                        extra="留空使用服务端默认值，实际期限受 IAM 根会话期限封顶。"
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
                <Button
                  type="primary"
                  disabled={actionsDisabled || !client.allowedActions.selectProtocol}
                  onClick={saveConfig}
                >
                  保存协议及配置
                </Button>
                <Tooltip title={enabledHint}>
                  <span>
                    <Button
                      disabled={actionsDisabled || Boolean(enabledHint)}
                      onClick={() => void run(() => setClientSsoEnabled(clientCode, !client.ssoEnabled))}
                    >
                      {client.ssoEnabled ? "停用 SSO" : "启用 SSO"}
                    </Button>
                  </span>
                </Tooltip>
                <Button
                  danger
                  disabled={actionsDisabled || !client.allowedActions.selectProtocol || client.ssoConfig === null}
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
            </Form>
          </Card>
          <Card title="SSO Secret" size="small" className={styles["secret-panel"]}>
            <Space orientation="vertical" size={16} style={{ width: "100%" }}>
              <Space orientation="vertical" size={4}>
                <Typography.Text strong>当前密钥</Typography.Text>
                {current ? (
                  <>
                    <Typography.Text code>{current.credentialId}</Typography.Text>
                    <Typography.Text type="secondary">
                      签发于 {new Date(current.createdAt).toLocaleString()}
                    </Typography.Text>
                  </>
                ) : (
                  <Typography.Text type="secondary">暂无有效密钥</Typography.Text>
                )}
              </Space>
              {previous && (
                <Space orientation="vertical" size={4}>
                  <Typography.Text strong>旧密钥（重叠期内）</Typography.Text>
                  <Typography.Text code>{previous.credentialId}</Typography.Text>
                  <Typography.Text>到期时间 {new Date(previous.expiresAt).toLocaleString()}</Typography.Text>
                  <Typography.Text type="secondary">
                    {previous.lastUsedAt
                      ? `最近调用 ${new Date(previous.lastUsedAt).toLocaleString()}`
                      : "尚未观测到旧密钥调用"}
                  </Typography.Text>
                </Space>
              )}
              {secret && (
                <Alert
                  type="warning"
                  title="新密钥只显示一次，请立即保存。关闭后无法再次查看。"
                  description={
                    <Space orientation="vertical">
                      <Typography.Text code>{secret.secret}</Typography.Text>
                      <Typography.Text>凭据编号 {secret.credentialId}</Typography.Text>
                      <Space>
                        <Button
                          onClick={async () => {
                            if (await copyTextToClipboard(secret.secret)) message.success("已复制 Secret");
                            else message.error("复制失败，请手动复制");
                          }}
                        >
                          复制 Secret
                        </Button>
                        <Button onClick={() => setSecret(undefined)}>隐藏 Secret</Button>
                      </Space>
                    </Space>
                  }
                />
              )}
              <Space wrap>
                <label htmlFor="sso-overlap-hours">重叠期（小时）</label>
                <InputNumber
                  id="sso-overlap-hours"
                  min={1}
                  max={168}
                  value={overlapHours}
                  onChange={setOverlapHours}
                  disabled={actionsDisabled || Boolean(rotateHint)}
                  status={invalidHours ? "error" : undefined}
                />
                <Tooltip title={invalidHours ? "请输入 1 到 168 之间的整数" : rotateHint}>
                  <span>
                    <Button disabled={actionsDisabled || Boolean(rotateHint) || invalidHours} onClick={confirmRotation}>
                      轮换 SSO Secret
                    </Button>
                  </span>
                </Tooltip>
              </Space>
              <Space wrap>
                <Button
                  danger
                  disabled={actionsDisabled || !previous || !client.allowedActions.revokePreviousSecret}
                  onClick={() => confirmRevocation(false)}
                >
                  提前撤销旧密钥
                </Button>
                <Button
                  danger
                  disabled={actionsDisabled || !(current || previous) || !client.allowedActions.revokeAllSecrets}
                  onClick={() => confirmRevocation(true)}
                >
                  紧急撤销全部密钥
                </Button>
              </Space>
            </Space>
          </Card>
        </>
      )}
    </div>
  );
}
