import ClientSsoPage from "@admin/pages/clients/ClientSsoPage";
import type { ClientSsoDetail } from "@admin/services/client-sso";
import { ClientSsoProtocol, OidcClientType, OidcScope, OidcTokenEndpointAuthMethod } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { HttpResponse, http } from "msw";
import { expect, it } from "vitest";
import { confirmModal } from "~admin/test/mocks/factories";
import { adminClientDetail } from "~admin/test/mocks/fixtures";
import { mockAdminRpc, mockCurrentAdminUser, rpcFailure } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { render, screen, waitFor, within } from "~admin/test/render";
import { registerAdminAppLifecycle, renderAdminApp } from "~admin/test/render-app";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();
registerAdminAppLifecycle();

const clientCode = "portal";
const path = `/iam-admin/clients/${clientCode}/sso`;
const openSso = () =>
  render(<ClientSsoPage />, {
    path: "/clients/:clientCode/sso",
    initialEntry: `/clients/${clientCode}/sso`,
  });
const initial: ClientSsoDetail = {
  ...adminClientDetail,
  clientCode,
  ssoConfig: null,
  allowedActions: { save: true, selectProtocol: true, setEnabled: true, rotateSecret: true, readSecret: true },
};
const configured: ClientSsoDetail = {
  ...initial,
  ssoConfig: {
    protocol: ClientSsoProtocol.CustomSso,
    callbackEndpoints: ["https://business.example/cb"],
    validRedirectUrls: ["https://business.example/*"],
    subjectClaims: ["subjectIdentifier"],
  },
};

const saveButton = () => screen.getByRole("button", { name: "保存协议及配置" });
const unknownResult = /操作未确认成功，可能已经生效/;
const rotationTitle = `轮换应用 ${clientCode} 的 SSO Secret？`;

it("handles lost Secret responses and audit failures without replay or leaking a Secret", async () => {
  const current = { ...initial, hasSsoSecret: true };
  let reads = 0;
  const secret = "CURRENT-SECRET";
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => current,
    "admin.clientSso.rotateSecret": () => rpcFailure(500),
    "admin.clientSso.readSecret": () => {
      reads++;
      if (reads === 3) return rpcFailure(500, DirectoryErrorCode.AdminClientSecretReadAuditFailed);
      return { secret, credentialId: "credential-current", updatedAt: "2026-09-14T00:00:00Z" };
    },
  });
  server.use(
    mockCurrentAdminUser(),
    http.post(
      "*/rpc/admin.clientSso.readSecret",
      () => {
        reads++;
        return HttpResponse.error();
      },
      { once: true },
    ),
    rpc.handler,
  );
  const app = openSso();
  const rotate = await screen.findByRole("button", { name: "轮换 SSO Secret" });
  await app.user.click(rotate);
  const dialog = within(await screen.findByRole("dialog", { name: rotationTitle }));
  expect(dialog.getByText("轮换后，旧 Secret 将立即失效。")).toBeVisible();
  await app.user.click(dialog.getByRole("button", { name: /取\s*消/ }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(rpc.collectMutationRequests()).toEqual([]);
  await app.user.click(rotate);
  await confirmModal(rotationTitle, "确认轮换");
  expect(await screen.findByText(unknownResult)).toBeVisible();
  expect(reads).toBe(0);
  const read = async () => {
    const button = screen.getByRole("button", { name: "读取当前 Secret" });
    await waitFor(() => expect(button).toBeEnabled());
    await app.user.click(button);
  };
  await read();
  expect(await screen.findByText(/当前 Secret 未取得，可能是响应丢失或权限不足/)).toBeVisible();
  expect(reads).toBe(1);
  await read();
  expect(await screen.findByText(secret, { exact: true })).toBeVisible();
  await app.user.click(screen.getByRole("button", { name: "复制 Secret" }));
  expect(await navigator.clipboard.readText()).toBe(secret);
  expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(secret);
  await read();
  expect(await screen.findByText(/读取审计未确认，未交付 Secret/)).toBeVisible();
  expect(screen.queryByText(secret)).not.toBeInTheDocument();
  expect(reads).toBe(3);
  await read();
  await screen.findByText(secret);
  const refresh = screen.getByRole("button", { name: "刷新详情" });
  await app.user.click(refresh);
  expect(screen.queryByText(secret)).not.toBeInTheDocument();
  await waitFor(() => expect(refresh).toBeEnabled());
  await read();
  await screen.findByText(secret);
  app.unmount();
  openSso();
  await screen.findByRole("button", { name: "读取当前 Secret" });
  expect(screen.queryByText(secret)).not.toBeInTheDocument();
  expect(reads).toBe(5);
  expect(rpc.collectMutationRequests().filter(({ procedure }) => procedure.endsWith("rotateSecret"))).toHaveLength(1);
});

it("configures OIDC, enables it, and switches directly to Custom SSO without unrelated writes", async () => {
  let current = initial;
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => current,
    "admin.clientSso.selectProtocol": ({ data }) => {
      current = { ...current, ssoConfig: data.config, hasSsoSecret: true };
      return { changed: true, result: current };
    },
    "admin.clientSso.setEnabled": ({ data }) => {
      current = { ...current, ssoEnabled: data.enabled };
      return { changed: true, result: current };
    },
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const { user } = openSso();
  async function select(label: string, value: string) {
    await user.click(await screen.findByLabelText(label, { exact: true }));
    await user.click(await screen.findByTitle(value, { exact: true }));
  }

  const enable = await screen.findByRole("button", { name: "启用 SSO" });
  expect(enable).toBeDisabled();
  await select("SSO 协议", "OIDC");
  await select("披露 scope", "iam:custom_attributes");
  await user.type(screen.getByLabelText("登录Redirect URIs"), "https://rp.example/cb{Enter}");
  await user.click(saveButton());
  await waitFor(() => expect(enable).toBeEnabled());
  await user.click(enable);
  expect(await screen.findByRole("button", { name: "停用 SSO" })).toBeEnabled();
  await select("SSO 协议", "Custom SSO");
  await select("主体披露字段", "profile:custom_attributes");
  const callbacks = screen.getByLabelText("回调地址");
  await user.type(callbacks, "https://business.example/cb{Enter}");
  await user.type(callbacks, "https://business.example/alternate-cb{Enter}");
  await user.type(screen.getByLabelText("Redirect URIs", { exact: true }), "https://business.example/*{Enter}");
  await user.click(saveButton());
  await waitFor(() => expect(current.ssoConfig?.protocol).toBe(ClientSsoProtocol.CustomSso));
  expect(current.ssoEnabled).toBe(true);

  expect(rpc.collectMutationRequests().map(({ procedure, input }) => [procedure, input])).toEqual([
    [
      "admin.clientSso.selectProtocol",
      {
        clientCode,
        data: {
          config: {
            protocol: ClientSsoProtocol.Oidc,
            clientType: OidcClientType.Public,
            redirectUris: ["https://rp.example/cb"],
            postLogoutRedirectUris: [],
            allowedScopes: [OidcScope.OpenId, OidcScope.IamCustomAttributes],
          },
        },
      },
    ],
    ["admin.clientSso.setEnabled", { clientCode, data: { enabled: true } }],
    [
      "admin.clientSso.selectProtocol",
      {
        clientCode,
        data: {
          config: {
            protocol: ClientSsoProtocol.CustomSso,
            callbackEndpoints: ["https://business.example/cb", "https://business.example/alternate-cb"],
            validRedirectUrls: ["https://business.example/*"],
            subjectClaims: ["subjectIdentifier", "profile:custom_attributes"],
          },
        },
      },
    ],
  ]);
});

it("saves and reloads Confidential OIDC settings, then omits them when switching to Public", async () => {
  const legacyConfig = {
    protocol: ClientSsoProtocol.Oidc,
    clientType: OidcClientType.Confidential,
    redirectUris: ["https://rp.example/cb"],
    postLogoutRedirectUris: [],
    allowedScopes: [OidcScope.OpenId],
  } satisfies NonNullable<ClientSsoDetail["ssoConfig"]>;
  let current: ClientSsoDetail = { ...initial, ssoConfig: legacyConfig };
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => current,
    "admin.clientSso.selectProtocol": ({ data }) => {
      current = { ...current, ssoConfig: data.config };
      return { changed: true, result: current };
    },
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const app = openSso();
  const authMethodLabel = "令牌端点认证方式";
  const pkceLabel = "强制 PKCE（S256）";
  const warn = "关闭 PKCE 会降低授权码拦截防护能力，仅建议用于暂不支持 PKCE 的存量机密客户端。";
  const basic = "client_secret_basic（HTTP Basic）";
  const post = "client_secret_post（表单凭据）";
  expect(await screen.findByTitle(basic, { exact: true })).toBeVisible();
  expect(screen.getByTitle(post, { exact: true })).toBeVisible();
  expect(screen.getByRole("switch", { name: pkceLabel })).toBeChecked();
  expect(screen.queryByText(warn)).not.toBeInTheDocument();
  await app.user.click(saveButton());
  const defaultConfig = {
    ...legacyConfig,
    tokenEndpointAuthMethods: [
      OidcTokenEndpointAuthMethod.ClientSecretBasic,
      OidcTokenEndpointAuthMethod.ClientSecretPost,
    ],
    pkceRequired: true,
  };
  await waitFor(() => expect(current.ssoConfig).toEqual(defaultConfig));
  await waitFor(() => expect(saveButton()).toBeEnabled());

  await app.user.click(screen.getByLabelText(authMethodLabel));
  await app.user.keyboard("{Backspace}{Backspace}");
  await app.user.click(saveButton());
  expect(await screen.findByText("请至少选择一种令牌端点认证方式")).toBeVisible();
  expect(rpc.collectMutationRequests()).toHaveLength(1);

  await app.user.click(screen.getByLabelText(authMethodLabel));
  await app.user.click(await screen.findByTitle(post, { exact: true }));
  await app.user.click(screen.getByRole("switch", { name: pkceLabel }));
  expect(await screen.findByText(warn)).toBeVisible();
  await app.user.click(saveButton());
  const compatibleConfig = {
    ...legacyConfig,
    tokenEndpointAuthMethods: [OidcTokenEndpointAuthMethod.ClientSecretPost],
    pkceRequired: false,
  };
  await waitFor(() => expect(current.ssoConfig).toEqual(compatibleConfig));

  app.unmount();
  const { user } = openSso();
  expect(await screen.findByTitle(post, { exact: true })).toBeVisible();
  expect(screen.queryByTitle(basic)).not.toBeInTheDocument();
  expect(screen.getByRole("switch", { name: pkceLabel })).not.toBeChecked();
  expect(await screen.findByText(warn)).toBeVisible();
  await user.click(screen.getByLabelText("OIDC 客户端类型"));
  await user.click(await screen.findByTitle("Public（none + S256）", { exact: true }));
  expect(screen.queryByLabelText(authMethodLabel)).not.toBeInTheDocument();
  expect(screen.queryByRole("switch", { name: pkceLabel })).not.toBeInTheDocument();
  expect(screen.queryByText(warn)).not.toBeInTheDocument();
  await user.click(saveButton());
  const publicConfig = { ...legacyConfig, clientType: OidcClientType.Public };
  await waitFor(() => expect(current.ssoConfig).toEqual(publicConfig));
  expect(rpc.collectMutationRequests().map(({ procedure, input }) => [procedure, input])).toEqual(
    [defaultConfig, compatibleConfig, publicConfig].map((config) => [
      "admin.clientSso.selectProtocol",
      { clientCode, data: { config } },
    ]),
  );
});

it("refreshes committed protocol facts and honors withdrawn actions without replay", async () => {
  let current = configured;
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => current,
    "admin.clientSso.selectProtocol": ({ data }) => {
      current = {
        ...current,
        ssoConfig: data.config,
        allowedActions: { ...current.allowedActions, selectProtocol: false },
      };
      return rpcFailure(500);
    },
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const app = openSso();
  await app.user.type(await screen.findByLabelText("回调地址"), "https://business.example/new{Enter}");
  await app.user.click(saveButton());
  expect(await screen.findByText(unknownResult)).toBeVisible();
  await waitFor(() => expect(saveButton()).toBeDisabled());
  await app.user.click(screen.getByRole("button", { name: "刷新详情" }));
  app.unmount();
  openSso();
  expect(await screen.findByTitle("https://business.example/new")).toBeVisible();
  expect(screen.getByTitle("https://business.example/cb")).toBeVisible();
  expect(saveButton()).toBeDisabled();
  expect(rpc.collectMutationRequests()).toHaveLength(1);
});

it("preserves Refresh Token configuration when saving another protocol field", async () => {
  const refreshToken = { enabled: true, accessTokenTtlSeconds: 60, ttlSeconds: 120 };
  const current: ClientSsoDetail = {
    ...initial,
    ssoConfig: {
      protocol: ClientSsoProtocol.CustomSso,
      callbackEndpoints: ["https://business.example/cb"],
      validRedirectUrls: ["https://business.example/*"],
      subjectClaims: ["subjectIdentifier"],
      refreshToken,
    },
  };
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => current,
    "admin.clientSso.selectProtocol": ({ data }) => ({ changed: true, result: { ...current, ssoConfig: data.config } }),
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const { user } = openSso();
  await user.type(await screen.findByLabelText("回调地址"), "https://business.example/new{Enter}");
  await user.click(saveButton());
  await waitFor(() =>
    expect(rpc.collectMutationRequests()).toMatchObject([
      {
        procedure: "admin.clientSso.selectProtocol",
        input: {
          clientCode,
          data: {
            config: {
              callbackEndpoints: ["https://business.example/cb", "https://business.example/new"],
              refreshToken,
            },
          },
        },
      },
    ]),
  );
});

it.each([path, `/iam-admin/clients/${clientCode}/edit?section=sso`])(
  "preserves drafts through refresh and blocks other actions and navigation at %s",
  async (entry) => {
    let current = configured;
    const rpc = mockAdminRpc({ "admin.clientSso.detail": () => current });
    server.use(mockCurrentAdminUser(), rpc.handler);
    const { user } = renderAdminApp(entry);
    const callback = await screen.findByLabelText("回调地址");
    await user.type(callback, "https://business.example/draft{Enter}");
    const rotate = screen.getByRole("button", { name: "轮换 SSO Secret" });
    const enable = screen.getByRole("button", { name: "启用 SSO" });
    const read = screen.getByRole("button", { name: "读取当前 Secret" });
    expect(rotate).toBeDisabled();
    expect(enable).toBeDisabled();
    expect(read).toBeEnabled();
    current = { ...current, allowedActions: { ...current.allowedActions, readSecret: false } };
    await user.click(screen.getByRole("button", { name: "刷新详情" }));
    await waitFor(() => expect(read).toBeDisabled());
    expect(screen.getByTitle("https://business.example/draft")).toBeVisible();
    expect(screen.getByTitle("https://business.example/cb")).toBeVisible();
    expect(rotate).toBeDisabled();
    expect(enable).toBeDisabled();
    const beforeUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(beforeUnload);
    expect(beforeUnload.defaultPrevented).toBe(true);
    await user.click(screen.getByRole("link", { name: /应用管理/ }));
    await screen.findByText("放弃未保存的修改？", { selector: ".ant-modal-confirm-title" });
    const dialog = within(screen.getByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: /取\s*消/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByTitle("https://business.example/draft")).toBeVisible();
    expect(rpc.collectMutationRequests()).toEqual([]);
  },
);

it("refreshes permissions after an unknown Secret rotation and never reads a forbidden Secret", async () => {
  const current = { ...initial, allowedActions: { ...initial.allowedActions, readSecret: false } };
  let rotations = 0;
  const rpc = mockAdminRpc({ "admin.clientSso.detail": () => current });
  server.use(
    mockCurrentAdminUser(),
    http.post("*/rpc/admin.clientSso.rotateSecret", () => {
      rotations++;
      current.allowedActions.rotateSecret = false;
      return HttpResponse.error();
    }),
    rpc.handler,
  );
  const { user } = openSso();
  const rotate = await screen.findByRole("button", { name: "轮换 SSO Secret" });
  const read = screen.getByRole("button", { name: "读取当前 Secret" });
  expect(read).toBeDisabled();
  await user.click(rotate);
  await confirmModal(rotationTitle, "确认轮换");
  expect(await screen.findByText(/操作未确认成功，可能已经生效/)).toBeVisible();
  await waitFor(() => expect(rotate).toBeDisabled());
  const refresh = screen.getByRole("button", { name: "刷新详情" });
  await waitFor(() => expect(refresh).toBeEnabled());
  await user.click(refresh);
  await waitFor(() =>
    expect(rpc.requests.filter(({ procedure }) => procedure === "admin.clientSso.detail")).toHaveLength(3),
  );
  expect(read).toBeDisabled();
  expect(rotate).toBeDisabled();
  expect(rotations).toBe(1);
  expect(rpc.collectMutationRequests()).toEqual([]);
});

it("allows changing SSO state with read-only protocol configuration", async () => {
  let current = { ...configured, allowedActions: { ...configured.allowedActions, selectProtocol: false } };
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => current,
    "admin.clientSso.setEnabled": ({ data }) => {
      current = { ...current, ssoEnabled: data.enabled };
      return { changed: true, result: current };
    },
  });
  server.use(rpc.handler);
  const { user } = openSso();
  expect(await screen.findByLabelText("回调地址")).toBeDisabled();
  expect(saveButton()).toBeDisabled();
  const enable = screen.getByRole("button", { name: "启用 SSO" });
  expect(enable).toBeEnabled();
  await user.click(enable);
  expect(await screen.findByRole("button", { name: "停用 SSO" })).toBeEnabled();
  expect(rpc.collectMutationRequests()).toMatchObject([
    { procedure: "admin.clientSso.setEnabled", input: { clientCode, data: { enabled: true } } },
  ]);
});

it("configures, reloads, validates, and disables Refresh Token settings from the Admin UI", async () => {
  let current: ClientSsoDetail = {
    ...initial,
    ssoConfig: {
      protocol: ClientSsoProtocol.Oidc,
      clientType: OidcClientType.Public,
      redirectUris: ["https://rp.example/cb"],
      postLogoutRedirectUris: [],
      allowedScopes: [OidcScope.OpenId],
    },
  };
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => current,
    "admin.clientSso.selectProtocol": ({ data }) => {
      current = { ...current, ssoConfig: data.config };
      return { changed: true, result: current };
    },
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const app = openSso();

  const toggle = await screen.findByRole("switch", { name: "启用在线 Refresh Token" });
  expect(toggle).not.toBeChecked();
  expect(screen.queryByLabelText("Access Token 有效期（秒）")).not.toBeInTheDocument();

  await app.user.click(toggle);
  const accessTtlInput = screen.getByLabelText("Access Token 有效期（秒）");
  const refreshTtlInput = screen.getByLabelText("Refresh Token 有效期（秒）");

  // Rejects accessTokenTtlSeconds > ttlSeconds before calling Admin API.
  await app.user.type(accessTtlInput, "300");
  await app.user.type(refreshTtlInput, "120");
  await app.user.click(saveButton());
  expect(await screen.findByText("Access Token 有效期不得大于 Refresh Token 有效期")).toBeVisible();
  expect(rpc.collectMutationRequests()).toEqual([]);

  // Saves valid custom TTLs and hydrates them after reload.
  await app.user.clear(accessTtlInput);
  await app.user.type(accessTtlInput, "60");
  await app.user.click(saveButton());
  await waitFor(() =>
    expect(current.ssoConfig).toMatchObject({
      refreshToken: { enabled: true, accessTokenTtlSeconds: 60, ttlSeconds: 120 },
    }),
  );

  app.unmount();
  const { user } = openSso();
  expect(await screen.findByRole("switch", { name: "启用在线 Refresh Token" })).toBeChecked();
  expect(screen.getByLabelText("Access Token 有效期（秒）")).toHaveValue("60");
  expect(screen.getByLabelText("Refresh Token 有效期（秒）")).toHaveValue("120");

  // Clearing optional TTL inputs falls back to server defaults.
  await user.clear(screen.getByLabelText("Access Token 有效期（秒）"));
  await user.clear(screen.getByLabelText("Refresh Token 有效期（秒）"));
  await user.click(saveButton());
  await waitFor(() => expect(current.ssoConfig).toMatchObject({ refreshToken: { enabled: true } }));
  expect(current.ssoConfig?.refreshToken).toEqual({ enabled: true });
  await waitFor(() => expect(saveButton()).toBeEnabled());

  // Disabling the toggle omits refreshToken from the submitted config.
  await user.click(screen.getByRole("switch", { name: "启用在线 Refresh Token" }));
  expect(screen.queryByLabelText("Access Token 有效期（秒）")).not.toBeInTheDocument();
  await user.click(saveButton());
  await waitFor(() => expect(current.ssoConfig?.refreshToken).toBeUndefined());
});
