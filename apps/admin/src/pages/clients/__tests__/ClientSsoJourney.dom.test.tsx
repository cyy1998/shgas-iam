import ClientSsoPage from "@admin/pages/clients/ClientSsoPage";
import { ClientSsoSettings } from "@admin/pages/clients/components/ClientSsoSettings";
import type { ClientSsoDetail } from "@admin/services/client-sso";
import { ClientSsoProtocol, OidcClientType, OidcScope, OidcTokenEndpointAuthMethod } from "@iam/contracts-core";

import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { confirmModal } from "~admin/test/mocks/factories";
import { adminClientSsoDetail } from "~admin/test/mocks/fixtures";
import { mockAdminRpc, mockCurrentAdminUser, rpcFailure } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { act, render, screen, waitFor, within } from "~admin/test/render";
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
  ...adminClientSsoDetail,
  clientCode,
  ssoConfig: null,
};
const publicOidc = {
  protocol: ClientSsoProtocol.Oidc,
  clientType: OidcClientType.Public,
  redirectUris: ["https://rp.example/cb"],
  postLogoutRedirectUris: [],
  allowedScopes: [OidcScope.OpenId],
} satisfies NonNullable<ClientSsoDetail["ssoConfig"]>;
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
const savedTitle = "确认已保存明文？";
const manualSave = "已手动保存，继续";

const issuedSecret = { secret: "ONLY-ONCE", credentialId: "new-id", createdAt: "2026-09-14T00:00:00Z" };

function readyRefreshButton() {
  return waitFor(() => {
    const button = screen.getByRole("button", { name: "刷新详情" });
    expect(button).toBeEnabled();
    expect(within(button).queryByLabelText("loading")).not.toBeInTheDocument();
    return button;
  });
}

it("preserves issuance through automatic refresh and only clears on explicit dismissal or refresh", async () => {
  let current = configured;
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => current,
    "admin.clientSso.selectProtocol": ({ data }) => {
      current = { ...current, ssoConfig: data.config };
      return { ...current, changed: true, issuedSecret };
    },
    "admin.clientSso.rotateSecret": () => ({ ...issuedSecret, secret: "ROTATED", previousCredential: null }),
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const { user } = openSso();
  await user.click(await screen.findByRole("button", { name: "保存协议及配置" }));
  await readyRefreshButton();
  expect(await screen.findByText(issuedSecret.secret)).toBeVisible();
  expect(screen.getByText(/只显示一次/)).toBeVisible();
  expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(issuedSecret.secret);
  await user.click(screen.getByRole("button", { name: "复制 Secret" }));
  expect(await navigator.clipboard.readText()).toBe(issuedSecret.secret);
  expect(screen.getByRole("status", { name: "复制结果" })).toHaveTextContent("已复制到剪贴板");
  await user.click(screen.getByRole("button", { name: "隐藏 Secret" }));
  expect(screen.queryByText(issuedSecret.secret)).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "轮换 SSO Secret" }));
  await confirmModal(rotationTitle, "确认轮换");
  expect(await screen.findByText("ROTATED")).toBeVisible();
  expect(rpc.collectMutationRequests().at(-1)?.input).toEqual({
    clientCode,
    overlapHours: 24,
    forceReplacePrevious: false,
  });
  await user.click(await readyRefreshButton());
  await confirmModal(savedTitle, "返回复制");
  await waitFor(() => expect(screen.queryByText(savedTitle)).not.toBeInTheDocument());
  expect(screen.getByText("ROTATED")).toBeVisible();
  await user.click(await readyRefreshButton());
  await confirmModal(savedTitle, manualSave);
  await waitFor(() => expect(screen.queryByText("ROTATED")).not.toBeInTheDocument());
});

it("keeps new plaintext available after a failed automatic refresh and guards retry", async () => {
  let issued = false;
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => (issued ? rpcFailure(500) : configured),
    "admin.clientSso.selectProtocol": () => {
      issued = true;
      return { ...configured, changed: true, issuedSecret };
    },
  });
  server.use(rpc.handler);
  const { user } = openSso();
  await user.click(await screen.findByRole("button", { name: "保存协议及配置" }));
  const retry = await screen.findByRole("button", { name: /^刷\s*新$/ });
  expect(saveButton()).toHaveAccessibleDescription(/应用详情加载失败/);
  expect(screen.getByRole("button", { name: "轮换 SSO Secret" })).toHaveAccessibleDescription(/应用详情加载失败/);
  await user.click(retry);
  await confirmModal(savedTitle, "返回复制");
  expect(screen.getByText(issuedSecret.secret)).toBeVisible();
  expect(rpc.requests.filter(({ procedure }) => procedure === "admin.clientSso.detail")).toHaveLength(2);
});

it("resets a successful copy on a new issuance and guards protocol writes that may replace it", async () => {
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => configured,
    "admin.clientSso.selectProtocol": () => ({ ...configured, changed: true, issuedSecret }),
    "admin.clientSso.rotateSecret": () => ({ ...issuedSecret, secret: "NEW-SECRET", previousCredential: null }),
  });
  server.use(rpc.handler);
  const { user } = openSso();
  await user.click(await screen.findByRole("button", { name: "保存协议及配置" }));
  await user.click(await screen.findByRole("button", { name: "复制 Secret" }));
  expect(await screen.findByText("已复制到剪贴板")).toBeVisible();
  await readyRefreshButton();
  const beforeUnload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(beforeUnload);
  expect(beforeUnload.defaultPrevented).toBe(false);
  await user.click(screen.getByRole("button", { name: "轮换 SSO Secret" }));
  await confirmModal(rotationTitle, "确认轮换");
  await screen.findByText("NEW-SECRET");
  await readyRefreshButton();
  expect(screen.getByRole("status", { name: "复制结果" })).not.toHaveTextContent("已复制");
  await user.click(saveButton());
  await confirmModal(savedTitle, "返回复制");
  expect(screen.getByText("NEW-SECRET")).toBeVisible();
  expect(rpc.collectMutationRequests()).toHaveLength(2);
});

it("keeps copy feedback scoped to the issuance even when the previous copy finishes late", async () => {
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => configured,
    "admin.clientSso.selectProtocol": () => ({ ...configured, changed: true, issuedSecret }),
    "admin.clientSso.rotateSecret": () => ({ ...issuedSecret, secret: "REPLACEMENT", previousCredential: null }),
  });
  server.use(rpc.handler);
  const { user } = openSso();
  await user.click(await screen.findByRole("button", { name: "保存协议及配置" }));
  const copy = await screen.findByRole("button", { name: "复制 Secret" });
  await readyRefreshButton();
  const pending = Promise.withResolvers<void>();
  const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockReturnValueOnce(pending.promise);
  try {
    await user.click(copy);
    expect(screen.getByRole("status", { name: "复制结果" })).toHaveTextContent("正在复制");
    await user.click(screen.getByRole("button", { name: "轮换 SSO Secret" }));
    await confirmModal(savedTitle, "返回复制");
    await waitFor(() => expect(screen.queryByText(savedTitle)).not.toBeInTheDocument());
    expect(rpc.collectMutationRequests()).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "轮换 SSO Secret" }));
    await confirmModal(savedTitle, manualSave);
    await confirmModal(rotationTitle, "确认轮换");
    expect(await screen.findByText("REPLACEMENT")).toBeVisible();
    await act(async () => pending.resolve());
    expect(screen.getByRole("status", { name: "复制结果" })).not.toHaveTextContent("已复制");
    await user.click(screen.getByRole("button", { name: "隐藏 Secret" }));
    await confirmModal(savedTitle, manualSave);
    await waitFor(() => expect(screen.queryByText("REPLACEMENT")).not.toBeInTheDocument());
  } finally {
    clipboard.mockRestore();
  }
});

it.each([path, `/iam-admin/clients/${clientCode}/edit?section=sso`])(
  "guards unacknowledged Secrets alongside protocol drafts at %s",
  async (entry) => {
    const rpc = mockAdminRpc({
      "admin.clientSso.detail": () => configured,
      "admin.clientSso.selectProtocol": () => ({ ...configured, changed: true, issuedSecret }),
    });
    server.use(mockCurrentAdminUser(), rpc.handler);
    const { user } = renderAdminApp(entry);
    await user.click(await screen.findByRole("button", { name: "保存协议及配置" }));
    await screen.findByText(issuedSecret.secret);
    await readyRefreshButton();
    const beforeUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(beforeUnload);
    expect(beforeUnload.defaultPrevented).toBe(true);
    const leave = screen.queryByRole("tab", { name: "基础信息" }) ?? screen.getByRole("link", { name: /应用管理/ });
    await user.click(leave);
    await waitFor(() => expect(screen.getByRole("button", { name: "返回复制" })).toHaveFocus());
    await confirmModal(savedTitle, "返回复制");
    await waitFor(() => expect(screen.queryByText(savedTitle)).not.toBeInTheDocument());
    expect(screen.getByText(issuedSecret.secret)).toBeVisible();
    await user.type(screen.getByLabelText("回调地址"), "https://business.example/new{Enter}");
    await user.click(leave);
    expect(await screen.findByText(/明文.*未保存的修改/)).toBeVisible();
    await confirmModal(savedTitle, manualSave);
    await waitFor(() => expect(screen.queryByText(issuedSecret.secret)).not.toBeInTheDocument());
    expect(rpc.collectMutationRequests()).toHaveLength(1);
  },
);

it.each([
  { config: null, message: /尚未配置 SSO 协议/ },
  { config: publicOidc, message: /OIDC Public 不使用 SSO Secret/ },
])("keeps management reachable without requiring a Secret for $message", async ({ config, message }) => {
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => ({ ...initial, ssoConfig: config }),
    "admin.clientSso.rotateSecret": () => ({ ...issuedSecret, previousCredential: null }),
  });
  server.use(rpc.handler);
  const { user } = openSso();
  expect(await screen.findByText(message)).toBeVisible();
  const manage = screen.getByRole("button", { name: "管理 SSO Secret" });
  expect(manage).toHaveAttribute("aria-expanded", "false");
  await user.click(manage);
  expect(manage).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByRole("button", { name: "提前撤销旧密钥" })).toHaveAccessibleDescription(/没有重叠期内的旧密钥/);
  expect(screen.getByRole("button", { name: "紧急撤销全部密钥" })).toHaveAccessibleDescription(/没有有效的 SSO 密钥/);
  await user.click(screen.getByRole("button", { name: "轮换 SSO Secret" }));
  await confirmModal(rotationTitle, "确认轮换");
  expect(await screen.findByText(issuedSecret.secret)).toBeVisible();
  await readyRefreshButton();
  expect(screen.queryByRole("button", { name: "管理 SSO Secret" })).not.toBeInTheDocument();
  expect(screen.getByText(issuedSecret.credentialId)).toBeVisible();
});

it("uses the saved protocol to explain active credentials while editing a different protocol", async () => {
  const previous = {
    credentialId: "old-id",
    createdAt: issuedSecret.createdAt,
    expiresAt: "2030-01-01T00:00:00Z",
    lastUsedAt: "2026-09-15T10:30:00Z",
  };
  server.use(
    mockAdminRpc({
      "admin.clientSso.detail": () => ({
        ...initial,
        ssoConfig: publicOidc,
        ssoSecretState: { current: null, previous },
      }),
    }).handler,
  );
  const { user } = openSso();
  expect(await screen.findByText("old-id")).toBeVisible();
  expect(screen.getByText(/最近调用/)).toHaveTextContent(new Date(previous.lastUsedAt).toLocaleString());
  expect(screen.getByRole("button", { name: "提前撤销旧密钥" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "紧急撤销全部密钥" })).toBeEnabled();
  await user.click(screen.getByLabelText("OIDC 客户端类型"));
  await user.click(await screen.findByTitle("Confidential（使用客户端 Secret）"));
  expect(screen.getByText(/OIDC Public 不使用 SSO Secret/)).toBeVisible();
  expect(screen.getByText(/不会自动撤销已有密钥/)).toBeVisible();
  expect(screen.getByRole("button", { name: "提前撤销旧密钥" })).toBeEnabled();
});

it("explains permissions on protocol controls and each credential action", async () => {
  const allowedActions = {
    ...initial.allowedActions,
    selectProtocol: false,
    setEnabled: false,
    rotateSecret: false,
    revokePreviousSecret: false,
    revokeAllSecrets: false,
  };
  server.use(
    mockAdminRpc({
      "admin.clientSso.detail": () => ({
        ...initial,
        ssoConfig: { ...publicOidc, clientType: OidcClientType.Confidential },
        allowedActions,
      }),
    }).handler,
  );
  openSso();
  const protocol = await screen.findByLabelText("SSO 协议");
  for (const control of [
    protocol,
    screen.getByLabelText("OIDC 客户端类型"),
    screen.getByLabelText("登录Redirect URIs"),
    saveButton(),
    ...screen.getAllByRole("switch"),
    screen.getByRole("button", { name: "移除 SSO 配置" }),
  ]) {
    expect(control).toBeDisabled();
    expect(control).toHaveAccessibleDescription(/没有配置 SSO 协议的权限/);
  }
  expect(screen.getByRole("button", { name: "启用 SSO" })).toHaveAccessibleDescription(/没有更改 SSO 启用状态的权限/);
  expect(screen.getByLabelText("重叠期（小时）")).toHaveAccessibleDescription(/没有轮换 SSO Secret 的权限/);
  expect(screen.getByRole("button", { name: "轮换 SSO Secret" })).toHaveAccessibleDescription(
    /没有轮换 SSO Secret 的权限/,
  );
  expect(screen.getByRole("button", { name: "提前撤销旧密钥" })).toHaveAccessibleDescription(
    /没有提前撤销旧密钥的权限/,
  );
  expect(screen.getByRole("button", { name: "紧急撤销全部密钥" })).toHaveAccessibleDescription(
    /没有撤销全部密钥的权限/,
  );
});

it("requires explicit forced rotation and confirms each revocation", async () => {
  const current = { credentialId: "current-id", createdAt: issuedSecret.createdAt };
  const previous = {
    createdAt: "2026-06-01T00:00:00Z",
    credentialId: "old-id",
    expiresAt: "2030-01-01T00:00:00Z",
    lastUsedAt: null,
  };
  let state: ClientSsoDetail["ssoSecretState"] = { current, previous };
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => ({ ...configured, ssoSecretState: state }),
    "admin.clientSso.rotateSecret": () => ({ ...issuedSecret, previousCredential: previous }),
    "admin.clientSso.revokePreviousSecret": () => {
      state = { current, previous: null };
      return { revoked: true, credentialId: previous.credentialId };
    },
    "admin.clientSso.revokeAllSecrets": () => {
      state = { current: null, previous: null };
      return { revokedCount: 1 };
    },
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const { user } = openSso();
  expect(await screen.findByText("尚未观测到旧密钥调用")).toBeVisible();
  for (const [name, credential] of [
    ["当前凭据", current],
    ["旧凭据", previous],
  ] as const) {
    const slot = within(screen.getByRole("region", { name }));
    expect(slot.getByText(credential.credentialId)).toBeVisible();
    expect(slot.getByText(/凭据编号.*仅用于标识，非 Secret 明文/)).toBeVisible();
    expect(slot.getByText(/签发时间/)).toHaveTextContent(new Date(credential.createdAt).toLocaleString());
  }
  expect(screen.getByText(/到期时间/)).toHaveTextContent(new Date(previous.expiresAt).toLocaleString());
  expect(screen.getByText(/已配置 SSO Secret.*明文.*遗忘请轮换/)).toBeVisible();
  const rotate = screen.getByRole("button", { name: "轮换 SSO Secret" });
  const hours = screen.getByLabelText("重叠期（小时）");
  await user.clear(hours);
  expect(rotate).toBeDisabled();
  expect(rotate).toHaveAccessibleDescription(/1 到 168 之间的整数/);
  expect(hours).toHaveAccessibleDescription(/1 到 168 之间的整数/);
  await user.type(hours, "8");
  await user.click(rotate);
  const dialog = within(await screen.findByRole("dialog", { name: rotationTitle }));
  expect(dialog.getByText(/强制轮换会立即撤销旧密钥/)).toBeVisible();
  await user.click(dialog.getByRole("button", { name: /取\s*消/ }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(rpc.collectMutationRequests()).toEqual([]);
  await user.click(rotate);
  await confirmModal(rotationTitle, "确认强制轮换");
  expect(await screen.findByText(issuedSecret.secret)).toBeVisible();
  expect(rpc.collectMutationRequests()[0]?.input).toEqual({ clientCode, overlapHours: 8, forceReplacePrevious: true });
  const revoke = screen.getByRole("button", { name: "提前撤销旧密钥" });
  await waitFor(() => expect(revoke).toBeEnabled());
  await user.click(revoke);
  await confirmModal(savedTitle, manualSave);
  await confirmModal("提前撤销旧密钥？", "确认撤销旧密钥");
  await waitFor(() => expect(screen.queryByText("old-id")).not.toBeInTheDocument());
  expect(screen.queryByText(issuedSecret.secret)).not.toBeInTheDocument();
  expect(revoke).toBeDisabled();
  const all = screen.getByRole("button", { name: "紧急撤销全部密钥" });
  await user.click(all);
  await confirmModal("紧急撤销全部密钥？", "确认撤销全部");
  expect(await screen.findByText("暂无有效密钥")).toBeVisible();
  expect(all).toBeDisabled();
});

it("configures OIDC, enables it, and switches directly to Custom SSO without unrelated writes", async () => {
  let current = initial;
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => current,
    "admin.clientSso.selectProtocol": ({ data }) => {
      current = { ...current, ssoConfig: data.config, hasSsoSecret: true };
      return { ...current, changed: true, issuedSecret: null };
    },
    "admin.clientSso.setEnabled": ({ data }) => {
      current = { ...current, ssoEnabled: data.enabled };
      return { ...current, changed: true, issuedSecret: null };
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
  expect(enable).toHaveAccessibleDescription(/请先配置 SSO 协议/);
  expect(screen.getByRole("button", { name: "移除 SSO 配置" })).toHaveAccessibleDescription(/没有已保存的 SSO 配置/);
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
      return { ...current, changed: true, issuedSecret: null };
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

it("loads, updates and clears the OIDC back-channel URL and sid requirement together", async () => {
  const saved = {
    ...publicOidc,
    backchannelLogoutUri: "https://rp.example/logout",
    backchannelLogoutSessionRequired: true,
  };
  let current: ClientSsoDetail = { ...initial, ssoConfig: saved };
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => current,
    "admin.clientSso.selectProtocol": ({ data }) => {
      current = { ...current, ssoConfig: data.config };
      return { ...current, changed: true, issuedSecret: null };
    },
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const { user } = openSso();
  const uri = await screen.findByLabelText("Back-Channel Logout 回调地址");
  const sid = screen.getByRole("switch", { name: "要求携带会话标识 sid" });
  const enable = screen.getByRole("button", { name: "启用 SSO" });
  expect(uri).toHaveValue(saved.backchannelLogoutUri);
  expect(sid).toBeChecked();

  await user.clear(uri);
  expect(sid).toBeDisabled();
  expect(sid).toHaveAccessibleDescription(/请先填写 Back-Channel Logout 回调地址/);
  expect(sid).not.toBeChecked();
  expect(enable).toBeDisabled();
  await user.click(await readyRefreshButton());
  await waitFor(() => expect(saveButton()).toBeEnabled());
  expect(uri).toHaveValue("");
  expect(sid).not.toBeChecked();

  const backchannelLogoutUri = "https://rp.example/new-logout";
  await user.type(uri, backchannelLogoutUri);
  expect(sid).toBeEnabled();
  expect(sid).not.toBeChecked();
  await user.click(sid);
  await user.click(saveButton());
  await waitFor(() => expect(enable).toBeEnabled());
  expect(current.ssoConfig).toEqual({ ...saved, backchannelLogoutUri });

  await user.clear(uri);
  await user.click(saveButton());
  await waitFor(() => expect(enable).toBeEnabled());
  expect(current.ssoConfig).toStrictEqual(publicOidc);
  expect(sid).toBeDisabled();
  expect(sid).not.toBeChecked();
});

it("rejects a back-channel URL with a fragment before submitting OIDC settings", async () => {
  const rpc = mockAdminRpc({ "admin.clientSso.detail": () => ({ ...initial, ssoConfig: publicOidc }) });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const { user } = openSso();
  await user.type(await screen.findByLabelText("Back-Channel Logout 回调地址"), "https://rp.example/logout#fragment");
  await user.click(saveButton());
  expect(await screen.findByText("必须是无 fragment、通配符或凭据的完整 HTTP/HTTPS 地址")).toBeVisible();
  expect(rpc.collectMutationRequests()).toEqual([]);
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
  await app.user.click(await readyRefreshButton());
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
    "admin.clientSso.selectProtocol": ({ data }) => ({
      changed: true,
      ...current,
      ssoConfig: data.config,
      issuedSecret: null,
    }),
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
    expect(rotate).toBeDisabled();
    expect(enable).toBeDisabled();
    expect(rotate).toHaveAccessibleDescription(/请先保存协议配置/);
    expect(screen.getByLabelText("重叠期（小时）")).toHaveAccessibleDescription(/请先保存协议配置/);
    expect(enable).toHaveAccessibleDescription(/请先保存协议配置/);
    current = { ...current, allowedActions: { ...current.allowedActions, selectProtocol: false } };
    await user.click(await readyRefreshButton());
    await waitFor(() => expect(saveButton()).toBeDisabled());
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

it("refreshes permissions after an unknown Secret rotation without replay", async () => {
  const current = { ...initial, allowedActions: { ...initial.allowedActions } };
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
  await user.click(await screen.findByRole("button", { name: "管理 SSO Secret" }));
  const rotate = await screen.findByRole("button", { name: "轮换 SSO Secret" });
  await user.click(rotate);
  await confirmModal(rotationTitle, "确认轮换");
  expect(await screen.findByText(/操作未确认成功，可能已经生效/)).toBeVisible();
  await waitFor(() => expect(rotate).toBeDisabled());
  await user.click(await readyRefreshButton());
  await waitFor(() =>
    expect(rpc.requests.filter(({ procedure }) => procedure === "admin.clientSso.detail")).toHaveLength(3),
  );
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
      return { ...current, changed: true, issuedSecret };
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
  expect(await screen.findByText(issuedSecret.secret)).toBeVisible();
  expect(rpc.collectMutationRequests()).toMatchObject([
    { procedure: "admin.clientSso.setEnabled", input: { clientCode, data: { enabled: true } } },
  ]);
});

it("configures, reloads, validates, and disables Refresh Token settings from the Admin UI", async () => {
  let current: ClientSsoDetail = { ...initial, ssoConfig: publicOidc };
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => current,
    "admin.clientSso.selectProtocol": ({ data }) => {
      current = { ...current, ssoConfig: data.config };
      return { ...current, changed: true, issuedSecret: null };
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

it("clears a revealed one-time Secret when clientCode changes without remounting", async () => {
  const otherClient: ClientSsoDetail = { ...configured, clientCode: "billing" };
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": ({ clientCode: requested }) => (requested === "billing" ? otherClient : configured),
    "admin.clientSso.rotateSecret": () => ({
      ...issuedSecret,
      previousCredential: null,
    }),
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const view = render(
    <ClientSsoSettings clientCode={clientCode} onDirtyChange={() => {}} onSecretPendingChange={() => {}} />,
  );
  await view.user.click(await screen.findByRole("button", { name: "轮换 SSO Secret" }));
  await confirmModal(rotationTitle, "确认轮换");
  expect(await screen.findByText(issuedSecret.secret)).toBeVisible();
  view.rerender(<ClientSsoSettings clientCode="billing" onDirtyChange={() => {}} onSecretPendingChange={() => {}} />);
  await waitFor(() => expect(screen.queryByText(issuedSecret.secret)).not.toBeInTheDocument());
});
