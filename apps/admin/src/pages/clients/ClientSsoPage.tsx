import { useKeyedLock } from "@admin/hooks/useKeyedLock";
import {
  type ClientSsoDetail,
  ClientSsoMutationRejectedError,
  type ClientSsoSecret,
  ClientSsoSecretReadError,
  clientSsoService,
} from "@admin/services/client-sso";
import { copyTextToClipboard } from "@admin/utils/clipboard";
import {
  ClientSsoConfigSchema,
  ClientSsoProtocol,
  getClientSsoTokenEndpointAuthMethod,
  isClientSsoPkceRequired,
  OidcClientType,
  OidcScope,
  OidcTokenEndpointAuthMethod,
  SUBJECT_CLAIMS,
} from "@iam/contracts-core";
import { Alert, Button, Card, Form, Modal, message, Select, Space, Spin, Switch, Tooltip, Typography } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "react-router";
import styles from "./ClientSettings.module.less";
import { useClientDraftGuard } from "./useClientDraftGuard";

type FormValues = {
  protocol: ClientSsoProtocol;
  clientType: OidcClientType;
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  allowedScopes: OidcScope[];
  tokenEndpointAuthMethod: OidcTokenEndpointAuthMethod;
  pkceRequired: boolean;
  callbackEndpoints: string[];
  validRedirectUrls: string[];
  subjectClaims: string[];
};

export default function ClientSsoPage() {
  const { clientCode = "" } = useParams<{ clientCode: string }>();
  const [dirty, setDirty] = useState(false);
  const [discardRevision, setDiscardRevision] = useState(0);
  const shouldBlock = useCallback(() => dirty, [dirty]);
  useClientDraftGuard(shouldBlock, () => {
    setDirty(false);
    setDiscardRevision((current) => current + 1);
  });
  return <ClientSsoSettings key={`${clientCode}:${discardRevision}`} onDirtyChange={setDirty} />;
}

export function ClientSsoSettings({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) {
  const { clientCode = "" } = useParams<{ clientCode: string }>();
  const [client, setClient] = useState<ClientSsoDetail>();
  const [error, setError] = useState(false);
  const [operationNotice, setOperationNotice] = useState<string>();
  const [dirty, setDirty] = useState(false);
  const dirtyFieldsRef = useRef<Set<keyof FormValues> | null>(null);
  if (dirtyFieldsRef.current === null) dirtyFieldsRef.current = new Set();
  const dirtyFields = dirtyFieldsRef.current;
  const operationLock = useKeyedLock<"sso-operation">();
  const busy = operationLock.isLocked("sso-operation");
  const [refreshing, setRefreshing] = useState(false);
  const [secret, setSecret] = useState<ClientSsoSecret>();
  const secretRequestRef = useRef(0);
  const detailRequestRef = useRef(0);
  const mounted = useRef(false);
  const [form] = Form.useForm<FormValues>();
  const protocol = Form.useWatch("protocol", form);
  const clientType = Form.useWatch("clientType", form);
  const pkceRequired = Form.useWatch("pkceRequired", form);

  const refresh = useCallback(
    async (savedFields: (keyof FormValues)[] = []) => {
      if (!mounted.current) return;
      const requestId = ++detailRequestRef.current;
      secretRequestRef.current += 1;
      setSecret(undefined);
      setRefreshing(true);
      try {
        const value = await clientSsoService.detail(clientCode);
        if (requestId !== detailRequestRef.current) return;
        setClient(value);
        for (const field of savedFields) dirtyFields.delete(field);
        setDirty(dirtyFields.size > 0);
        setError(false);
        const config = value.ssoConfig;
        const refreshed: Partial<FormValues> = {
          protocol: config?.protocol,
          clientType: config?.protocol === ClientSsoProtocol.Oidc ? config.clientType : OidcClientType.Public,
          redirectUris: config?.protocol === ClientSsoProtocol.Oidc ? config.redirectUris : [],
          postLogoutRedirectUris: config?.protocol === ClientSsoProtocol.Oidc ? config.postLogoutRedirectUris : [],
          allowedScopes: config?.protocol === ClientSsoProtocol.Oidc ? config.allowedScopes : [OidcScope.OpenId],
          tokenEndpointAuthMethod:
            config?.protocol === ClientSsoProtocol.Oidc && config.clientType === OidcClientType.Confidential
              ? getClientSsoTokenEndpointAuthMethod(config)
              : OidcTokenEndpointAuthMethod.ClientSecretBasic,
          pkceRequired: config?.protocol === ClientSsoProtocol.Oidc ? isClientSsoPkceRequired(config) : true,
          callbackEndpoints: config?.protocol === ClientSsoProtocol.CustomSso ? config.callbackEndpoints : [],
          validRedirectUrls: config?.protocol === ClientSsoProtocol.CustomSso ? config.validRedirectUrls : [],
          subjectClaims:
            config?.protocol === ClientSsoProtocol.CustomSso ? config.subjectClaims : ["subjectIdentifier"],
        };
        for (const field of dirtyFields) delete refreshed[field];
        form.setFieldsValue(refreshed);
      } catch {
        if (requestId === detailRequestRef.current) setError(true);
      } finally {
        if (requestId === detailRequestRef.current) setRefreshing(false);
      }
    },
    [clientCode, dirtyFields, form],
  );
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
      detailRequestRef.current += 1;
      secretRequestRef.current += 1;
    };
  }, [refresh]);

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  async function run(
    operation: () => ReturnType<typeof clientSsoService.save>,
    savedFields: (keyof FormValues)[] = [],
  ) {
    if (refreshing || !mounted.current) return;
    const release = operationLock.tryAcquire("sso-operation");
    if (!release) return;
    setSecret(undefined);
    setOperationNotice(undefined);
    try {
      const result = await operation();
      if (!mounted.current) return;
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

  async function readSecret() {
    if (refreshing || !mounted.current) return;
    const release = operationLock.tryAcquire("sso-operation");
    if (!release) return;
    const requestId = ++secretRequestRef.current;
    setSecret(undefined);
    setOperationNotice(undefined);
    try {
      const current = await clientSsoService.readSecret(clientCode);
      if (requestId !== secretRequestRef.current) return;
      setSecret(current);
      message.success(current ? "已审计并读取当前 Secret" : "当前没有 SSO Secret");
    } catch (failure) {
      if (requestId !== secretRequestRef.current) return;
      setOperationNotice(
        failure instanceof ClientSsoSecretReadError ? failure.message : "当前 Secret 未取得，请主动重新读取。",
      );
    } finally {
      release();
    }
  }

  function saveConfig() {
    const values = form.getFieldsValue();
    if (!values.protocol) {
      message.error("请选择 SSO 协议");
      return;
    }
    const parsed = ClientSsoConfigSchema.safeParse(
      values.protocol === ClientSsoProtocol.Oidc
        ? {
            protocol: values.protocol,
            clientType: values.clientType,
            redirectUris: values.redirectUris,
            postLogoutRedirectUris: values.postLogoutRedirectUris,
            allowedScopes: values.allowedScopes,
            ...(values.clientType === OidcClientType.Confidential
              ? { tokenEndpointAuthMethod: values.tokenEndpointAuthMethod, pkceRequired: values.pkceRequired }
              : {}),
          }
        : {
            protocol: values.protocol,
            callbackEndpoints: values.callbackEndpoints,
            validRedirectUrls: values.validRedirectUrls,
            subjectClaims: values.subjectClaims,
          },
    );
    if (!parsed.success) {
      message.error(parsed.error.issues[0]?.message ?? "配置无效");
      return;
    }
    void run(
      () => clientSsoService.selectProtocol(clientCode, parsed.data),
      [
        "protocol",
        "clientType",
        "redirectUris",
        "postLogoutRedirectUris",
        "allowedScopes",
        "tokenEndpointAuthMethod",
        "pkceRequired",
        "callbackEndpoints",
        "validRedirectUrls",
        "subjectClaims",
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
  const actionsDisabled = busy || error || refreshing;
  return (
    <div className={styles["sso-layout"]}>
      {operationNotice && <Alert type="error" showIcon title={operationNotice} />}
      {error && (
        <Alert
          type="error"
          title="应用详情加载失败"
          action={
            <Button loading={refreshing} disabled={busy || refreshing} onClick={() => void refresh()}>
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
                onClick={() => void refresh()}
              >
                刷新详情
              </Button>
            }
          >
            <Form
              form={form}
              layout="vertical"
              disabled={busy || error || !client.allowedActions.selectProtocol}
              onValuesChange={(changed: Partial<FormValues>) => {
                for (const field of Object.keys(changed) as (keyof FormValues)[]) dirtyFields.add(field);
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
                      <Form.Item name="tokenEndpointAuthMethod" label="令牌端点认证方式">
                        <Select
                          options={[
                            {
                              value: OidcTokenEndpointAuthMethod.ClientSecretBasic,
                              label: "client_secret_basic（HTTP Basic，推荐）",
                            },
                            {
                              value: OidcTokenEndpointAuthMethod.ClientSecretPost,
                              label: "client_secret_post（表单凭据）",
                            },
                          ]}
                        />
                      </Form.Item>
                      <Form.Item name="pkceRequired" label="强制 PKCE（S256）" valuePropName="checked">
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
                      onClick={() => void run(() => clientSsoService.setEnabled(clientCode, !client.ssoEnabled))}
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
                          () => clientSsoService.selectProtocol(clientCode, null),
                          Object.keys(form.getFieldsValue(true)) as (keyof FormValues)[],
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
              <Space wrap>
                <Tooltip title={rotateHint}>
                  <span>
                    <Button
                      disabled={actionsDisabled || Boolean(rotateHint)}
                      onClick={() =>
                        Modal.confirm({
                          title: `轮换应用 ${clientCode} 的 SSO Secret？`,
                          content: "轮换后，旧 Secret 将立即失效。",
                          okText: "确认轮换",
                          cancelText: "取消",
                          okType: "danger",
                          onOk: () => run(() => clientSsoService.rotateSecret(clientCode)),
                        })
                      }
                    >
                      轮换 SSO Secret
                    </Button>
                  </span>
                </Tooltip>
                <Button
                  disabled={actionsDisabled || !client.allowedActions.readSecret}
                  onClick={() => void readSecret()}
                >
                  读取当前 Secret
                </Button>
              </Space>
              {secret && (
                <Alert
                  type="info"
                  title="本次审计读取的 Secret"
                  description={
                    <Space orientation="vertical">
                      <Typography.Text code>{secret.secret}</Typography.Text>
                      <Typography.Text>
                        凭据身份：{secret.credentialId}；更新时间：
                        {secret.updatedAt}
                      </Typography.Text>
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
            </Space>
          </Card>
        </>
      )}
    </div>
  );
}
