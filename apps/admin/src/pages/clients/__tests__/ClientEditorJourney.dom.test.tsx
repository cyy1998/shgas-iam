import ClientsPage from "@admin/pages/clients";
import ClientSsoPage from "@admin/pages/clients/ClientSsoPage";
import ClientEditPage from "@admin/pages/clients/edit";
import type { ClientSsoDetail } from "@admin/services/client-sso";
import { ClientSsoProtocol, ClientStatus } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { message } from "antd";
import { expect, it } from "vitest";
import { confirmModal, selectAntdOption } from "~admin/test/mocks/factories";
import { adminClientDetail, adminClientSearchResult, adminClientSsoDetail } from "~admin/test/mocks/fixtures";
import { mockAdminRpc, mockCurrentAdminUser, rpcFailure } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { act, fireEvent, render, screen, waitFor, within } from "~admin/test/render";
import { registerAdminAppLifecycle, renderAdminApp } from "~admin/test/render-app";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();
registerAdminAppLifecycle();

const listPath = "/iam-admin/clients";
const editPath = `${listPath}/iam-admin/edit`;
const defaultSso: ClientSsoDetail = {
  ...adminClientSsoDetail,
  ssoConfig: null,
};

function fill(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
}

it("opens the created editor with persisted facts", async () => {
  const rpc = mockAdminRpc({
    "admin.client.create": ({ clientCode }) => ({ changed: true, result: { ...adminClientDetail, clientCode } }),
    "admin.client.detail": ({ clientCode }) => ({ ...adminClientDetail, clientCode, clientName: "新门户" }),
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const { user, router } = renderAdminApp(listPath);
  await user.click(await screen.findByRole("button", { name: /新建应用/ }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/仅用于内部 API.*SSO Secret/)).toBeVisible();
  fill(dialog.getByLabelText("应用编码"), "portal cn");
  fill(dialog.getByLabelText("应用名称"), "门户");
  fill(dialog.getByLabelText("通用应用密钥"), "basic-secret");
  await user.click(dialog.getByRole("button", { name: "创建并编辑" }));

  await screen.findByRole("tab", { name: "基础信息" });
  expect(screen.getByLabelText("应用名称")).toHaveValue("新门户");
  expect(screen.getByText(/应用编码.*portal cn/)).toBeVisible();
  expect(screen.getByText(/仅用于内部 API.*SSO Secret/)).toBeVisible();
  expect(router.state.location).toMatchObject({
    pathname: `${listPath}/portal%20cn/edit`,
    search: "?section=basic",
  });
  expect(rpc.collectMutationRequests().map(({ procedure }) => procedure)).toEqual(["admin.client.create"]);
  expect(rpc.requests.filter(({ procedure }) => procedure === "admin.client.detail").map(({ input }) => input)).toEqual(
    [{ clientCode: "portal cn" }],
  );
});

it("guards a credential draft across tabs, history, and closing the document", async () => {
  const rpc = mockAdminRpc({ "admin.clientSso.detail": () => defaultSso });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const { user, router } = renderAdminApp(listPath);
  expect(screen.queryByRole("link", { name: "SSO 启用" })).not.toBeInTheDocument();
  await user.click(await screen.findByRole("link", { name: "编辑" }));
  expect(await screen.findByRole("tab", { name: "基础信息" })).toHaveAttribute("aria-selected", "true");
  expect(router.state.location).toMatchObject({ pathname: editPath, search: "?section=basic" });
  fill(await screen.findByLabelText("通用应用密钥"), "unsaved-secret");

  const beforeUnload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(beforeUnload);
  expect(beforeUnload.defaultPrevented).toBe(true);

  const ssoTab = screen.getByRole("tab", { name: "SSO 配置" });
  await user.click(ssoTab);
  await screen.findByText("放弃未保存的修改？", { selector: ".ant-modal-confirm-title" });
  await user.click(screen.getByRole("button", { name: /取\s*消/ }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.getByLabelText("通用应用密钥")).toHaveValue("unsaved-secret");
  expect(router.state.location.search).toBe("?section=basic");

  await user.click(ssoTab);
  await user.click(await screen.findByRole("button", { name: "放弃修改" }));
  await waitFor(() => expect(router.state.location.search).toBe("?section=sso"));
  await user.click(screen.getByRole("tab", { name: "基础信息" }));
  expect(await screen.findByLabelText("通用应用密钥")).toHaveValue(adminClientDetail.clientSecret);
  fill(screen.getByLabelText("通用应用密钥"), "another-secret");
  await act(async () => router.navigate(-1));
  await user.click(await screen.findByRole("button", { name: "放弃修改" }));
  await waitFor(() => expect(router.state.location.search).toBe("?section=sso"));
  await user.click(screen.getByRole("button", { name: /返回应用列表/ }));
  await user.click(await screen.findByRole("link", { name: "编辑" }));
  expect(await screen.findByLabelText("通用应用密钥")).toHaveValue(adminClientDetail.clientSecret);
  expect(rpc.collectMutationRequests()).toEqual([]);
});

it("normalizes an unknown section and returns to the list after deletion", async () => {
  const rpc = mockAdminRpc();
  server.use(mockCurrentAdminUser(), rpc.handler);
  const { user, router } = renderAdminApp(`${editPath}?section=unknown`);
  expect(await screen.findByRole("tab", { name: "基础信息" })).toHaveAttribute("aria-selected", "true");
  expect(router.state.location.search).toBe("?section=basic");
  await user.click(screen.getByRole("button", { name: "删除应用" }));
  await screen.findByText("删除应用 IAM 管理后台？", { selector: ".ant-modal-confirm-title" });
  const confirm = () => within(screen.getByRole("dialog")).getByRole("button", { name: /确\s*定/ });
  await waitFor(() => expect(confirm()).toBeVisible());
  fireEvent.click(confirm());
  await waitFor(() => expect(rpc.collectMutationRequests()).toHaveLength(1));
  await waitFor(() => expect(router.state.location.pathname).toBe(listPath));
  expect(rpc.collectMutationRequests()).toMatchObject([
    { procedure: "admin.client.delete", input: { clientCode: "iam-admin" } },
  ]);
});

it("validates, saves and reopens multiple Custom SSO callback addresses", async () => {
  let current = { ...defaultSso };
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => current,
    "admin.clientSso.selectProtocol": ({ data }) => {
      current = { ...current, ssoConfig: data.config };
      return { ...current, changed: true, issuedSecret: null };
    },
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const reopen = () =>
    render(<ClientSsoPage />, { path: "/clients/:clientCode/sso", initialEntry: "/clients/iam-admin/sso" });
  const app = reopen();
  const save = () => app.user.click(screen.getByRole("button", { name: "保存协议及配置" }));

  await app.user.click(await screen.findByLabelText("SSO 协议", { exact: true }));
  await app.user.click(await screen.findByTitle("Custom SSO", { exact: true }));
  const redirects = screen.getByLabelText("Redirect URIs", { exact: true });
  await app.user.type(redirects, "https://app.test/home{Enter}");
  await screen.findByTitle("https://app.test/home");
  await save();
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(rpc.collectMutationRequests()).toEqual([]);

  await act(async () => message.destroy());
  const callbacks = screen.getByLabelText("回调地址");
  const primary = "https://app.test/sso/callback";
  const invalid = `${primary}#fragment`;
  await app.user.type(callbacks, `${primary}{Enter}${invalid}{Enter}`);
  await save();
  expect(await screen.findByText("必须是无 fragment、通配符或凭据的完整 HTTP/HTTPS 地址")).toBeVisible();
  expect(rpc.collectMutationRequests()).toEqual([]);

  const removeInvalid = screen.getByTitle(invalid).querySelector(".ant-select-selection-item-remove");
  if (!removeInvalid) throw new Error("Expected a removable callback tag");
  await app.user.click(removeInvalid);
  expect(screen.queryByTitle(invalid)).not.toBeInTheDocument();
  const secondary = "https://app.test/alternate/callback";
  await app.user.type(callbacks, `${secondary}{Enter}`);
  await save();
  await waitFor(() =>
    expect(current.ssoConfig).toEqual({
      protocol: ClientSsoProtocol.CustomSso,
      callbackEndpoints: [primary, secondary],
      validRedirectUrls: ["https://app.test/home"],
      subjectClaims: ["subjectIdentifier"],
    }),
  );
  await waitFor(() => expect(screen.getByRole("button", { name: "启用 SSO" })).toBeEnabled());

  app.unmount();
  reopen();
  expect(await screen.findByTitle(primary)).toBeVisible();
  expect(screen.getByTitle(secondary)).toBeVisible();
  expect(screen.queryByTitle(invalid)).not.toBeInTheDocument();
  expect(rpc.collectMutationRequests()).toHaveLength(1);
});

function renderEditor() {
  return render(<ClientEditPage />, {
    path: "/clients/:clientCode/edit",
    initialEntry: "/clients/iam-admin/edit?section=basic",
  });
}

it("keeps saved values visible while details refresh and offers a read-only retry", async () => {
  const refreshing = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  let reads = 0;
  let client = adminClientDetail;
  const rpc = mockAdminRpc({
    "admin.client.detail": async () => {
      if (++reads === 2) {
        refreshing.resolve();
        await reply.promise;
        return rpcFailure(500);
      }
      return client;
    },
    "admin.client.update": ({ data }) => {
      client = { ...client, clientName: data.clientName?.trim() ?? client.clientName };
      return { changed: true, result: null };
    },
  });
  server.use(rpc.handler);
  const { user } = renderEditor();
  const name = await screen.findByLabelText("应用名称");
  const save = screen.getByRole("button", { name: "保存基础信息" });
  const saveSecret = screen.getByRole("button", { name: "保存内部 API 凭据" });
  fill(name, " 新名称 ");
  await user.click(save);
  await refreshing.promise;
  try {
    expect(name).toHaveValue(" 新名称 ");
    expect(await within(save).findByRole("img", { name: "loading" })).toBeVisible();
    expect(within(saveSecret).queryByRole("img", { name: "loading" })).not.toBeInTheDocument();
    expect(saveSecret).toBeDisabled();
    expect(saveSecret).toHaveAccessibleDescription(/正在刷新应用详情/);
    expect(screen.getByRole("button", { name: "删除应用" })).toBeDisabled();
  } finally {
    reply.resolve();
  }
  await user.click(await screen.findByRole("button", { name: "重新加载详情" }));
  await waitFor(() => expect(name).toHaveValue("新名称"));
  expect(screen.queryByText(/应用详情刷新失败/)).not.toBeInTheDocument();
  expect(rpc.collectMutationRequests()).toHaveLength(1);
});

it("allows navigation after restoring the original profile and credential values", async () => {
  server.use(mockAdminRpc().handler);
  const { router } = renderEditor();
  const name = await screen.findByLabelText("应用名称");
  const secret = screen.getByLabelText("通用应用密钥");
  const saveSecret = screen.getByRole("button", { name: "保存内部 API 凭据" });
  const updateStatus = screen.getByRole("button", { name: "更新全局状态" });
  expect(updateStatus).toHaveAccessibleDescription(/全局状态未变更/);
  fill(name, "临时名称");
  fill(secret, "temporary-secret");
  expect(saveSecret).toBeDisabled();
  expect(saveSecret).toHaveAccessibleDescription(/先保存或还原应用资料/);
  expect(updateStatus).toHaveAccessibleDescription(/先保存或还原应用资料/);
  expect(screen.getByRole("button", { name: "删除应用" })).toBeEnabled();
  fill(name, adminClientDetail.clientName);
  expect(saveSecret).toBeEnabled();
  expect(screen.getByRole("button", { name: "保存基础信息" })).toBeEnabled();
  expect(updateStatus).toHaveAccessibleDescription(/先保存或还原内部 API 凭据/);
  fill(secret, adminClientDetail.clientSecret);
  expect(updateStatus).toHaveAccessibleDescription(/全局状态未变更/);
  await act(async () => router.navigate("/clients"));
  expect(router.state.location.pathname).toBe("/clients");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("submits structured protocol and enable filters and displays only the matching result", async () => {
  const rpc = mockAdminRpc({
    "admin.client.search": ({ conditions }) => {
      const exact = conditions?.exactConditions;
      return exact?.ssoProtocols?.[0] === ClientSsoProtocol.CustomSso && exact.ssoEnabled === false
        ? adminClientSearchResult
        : { result: [], total: 0 };
    },
  });
  server.use(rpc.handler);
  const { user } = render(<ClientsPage />);
  const last = () => rpc.requests.filter(({ procedure }) => procedure === "admin.client.search").at(-1)?.input;
  await waitFor(() => expect(last()).toBeDefined());
  expect(screen.queryByText("IAM 管理后台")).not.toBeInTheDocument();
  for (const [name, label] of [
    ["全局状态", "维护中"],
    ["SSO 协议", "Custom SSO"],
    ["SSO 启用", "已停用"],
  ]) {
    await selectAntdOption(screen.getByRole("combobox", { name }), label);
  }
  expect(await screen.findByText("IAM 管理后台")).toBeVisible();
  expect(within(screen.getByRole("table")).getByText("已停用")).toBeVisible();
  expect(last()).toMatchObject({
    conditions: {
      exactConditions: {
        statuses: [ClientStatus.Maintenance],
        ssoProtocols: [ClientSsoProtocol.CustomSso],
        ssoEnabled: false,
      },
    },
  });
  await user.click(screen.getByRole("button", { name: /重\s*置/ }));
  await waitFor(() => expect(last()).toMatchObject({ conditions: { exactConditions: {} } }));
});

it("returns to page one when the last row disappears or filters change", async () => {
  const apps = Array.from({ length: 21 }, (_, index) => ({
    ...adminClientDetail,
    clientCode: `client-${index + 1}`,
    clientName: `应用 ${index + 1}`,
  }));
  let total = apps.length;
  const rpc = mockAdminRpc({
    "admin.client.search": ({ pageNum = 1, pageSize = 20 }) => ({
      result: apps.slice(0, total).slice((pageNum - 1) * pageSize, pageNum * pageSize),
      total,
    }),
  });
  server.use(rpc.handler);
  const { user } = render(<ClientsPage />);
  await screen.findByText("应用 1", { exact: true });
  await user.click(screen.getByRole("button", { name: "页 2" }));
  expect(await screen.findByText("应用 21", { exact: true })).toBeVisible();
  total--;
  await user.click(screen.getByRole("img", { name: "reload" }));
  expect(await screen.findByText("应用 1", { exact: true })).toBeVisible();
  expect(screen.queryByText("应用 21", { exact: true })).not.toBeInTheDocument();

  total++;
  await user.click(screen.getByRole("img", { name: "reload" }));
  await user.click(await screen.findByRole("button", { name: "页 2" }));
  await screen.findByText("应用 21", { exact: true });
  await selectAntdOption(screen.getByRole("combobox", { name: "全局状态" }), "维护中");
  expect(await screen.findByText("应用 1", { exact: true })).toBeVisible();
  expect(rpc.requests.at(-1)?.input).toMatchObject({
    pageNum: 1,
    conditions: { exactConditions: { statuses: [ClientStatus.Maintenance] } },
  });
  await user.click(await screen.findByRole("button", { name: "页 2" }));
  await screen.findByText("应用 21", { exact: true });
  await user.click(screen.getByRole("button", { name: /重\s*置/ }));
  expect(await screen.findByText("应用 1", { exact: true })).toBeVisible();
  expect(rpc.requests.at(-1)?.input).toMatchObject({ pageNum: 1, conditions: { exactConditions: {} } });
});

it("keeps loading until reads settle and distinguishes temporary failure from a missing client", async () => {
  const pending = Promise.withResolvers<void>();
  const retry = Promise.withResolvers<void>();
  let reads = 0;
  server.use(
    mockAdminRpc({
      "admin.client.detail": async () => {
        if (++reads === 1) {
          await pending.promise;
          return rpcFailure(500);
        }
        await retry.promise;
        return adminClientDetail;
      },
    }).handler,
  );
  const { user } = renderEditor();
  try {
    expect(await screen.findByTestId("client-edit-loading")).toBeVisible();
  } finally {
    pending.resolve();
  }
  expect(await screen.findByText("应用详情加载失败")).toBeVisible();
  expect(screen.queryByRole("tab", { name: "基础信息" })).not.toBeInTheDocument();
  expect(reads).toBe(1);
  await user.click(screen.getByRole("button", { name: /重\s*试/ }));
  try {
    expect(await screen.findByTestId("client-edit-loading")).toBeVisible();
    expect(screen.queryByText("应用详情加载失败")).not.toBeInTheDocument();
  } finally {
    retry.resolve();
  }
  expect(await screen.findByRole("tab", { name: "基础信息" })).toBeVisible();
  expect(screen.queryByTestId("client-edit-loading")).not.toBeInTheDocument();
  expect(reads).toBe(2);
});

it("ignores a late detail response after navigating to another application", async () => {
  const firstRead = Promise.withResolvers<void>();
  const firstReply = Promise.withResolvers<void>();
  const rpc = mockAdminRpc({
    "admin.client.detail": async ({ clientCode }) => {
      if (clientCode === adminClientDetail.clientCode) {
        firstRead.resolve();
        await firstReply.promise;
        return adminClientDetail;
      }
      return { ...adminClientDetail, clientName: "第二个应用", clientCode };
    },
  });
  server.use(rpc.handler);
  const { router } = renderEditor();
  await firstRead.promise;
  try {
    await act(async () => router.navigate("/clients/second/edit?section=basic"));
    expect(await screen.findByLabelText("应用名称")).toHaveValue("第二个应用");
  } finally {
    await act(async () => firstReply.resolve());
  }
  expect(screen.getByLabelText("应用名称")).toHaveValue("第二个应用");
});

it("writes profile, credentials and global status separately and refreshes each outcome", async () => {
  let client = { ...adminClientDetail };
  let statusAttempts = 0;
  const rpc = mockAdminRpc({
    "admin.client.detail": () => client,
    "admin.client.update": ({ data }) => {
      const changed = data.clientSecret !== undefined || data.clientName !== client.clientName;
      client = {
        ...client,
        clientName: data.clientName ?? client.clientName,
        clientSecret: data.clientSecret ?? client.clientSecret,
      };
      return { changed, result: null };
    },
    "admin.client.updateStatus": ({ status }) => {
      statusAttempts++;
      if (statusAttempts === 2) return { changed: false, result: null };
      client = { ...client, status };
      return { changed: true, result: null };
    },
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const { router } = renderEditor();
  const clientCode = adminClientDetail.clientCode;
  const inputs = (procedure: string) =>
    rpc.requests.filter((request) => request.procedure === `admin.client.${procedure}`).map(({ input }) => input);
  const secret = await screen.findByLabelText("通用应用密钥");
  const name = screen.getByLabelText("应用名称");
  const save = async () => fireEvent.click(await screen.findByRole("button", { name: "保存基础信息" }));
  const statusSubmit = () => screen.findByRole("button", { name: "更新全局状态" });
  const changeStatus = async (label: string) => {
    await selectAntdOption(screen.getByRole("combobox", { name: "全局状态" }), label);
    const button = await waitFor(() => {
      const candidate = screen.getByRole("button", { name: "更新全局状态" });
      expect(candidate).toBeEnabled();
      return candidate;
    });
    fireEvent.click(button);
  };
  fill(secret, "explicit-new-secret");
  fill(name, "新的应用名称");
  client = { ...client, status: ClientStatus.Disable };
  await save();
  expect(await screen.findByText("基础信息已保存")).toBeVisible();
  expect(secret).toHaveValue("explicit-new-secret");
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "全局状态" }).closest(".ant-select")).toHaveTextContent("停用"),
  );
  expect(inputs("update")).toEqual([
    {
      clientCode,
      data: {
        clientName: "新的应用名称",
        url: adminClientDetail.url,
        description: adminClientDetail.description,
        extAttributes: {},
      },
    },
  ]);
  fireEvent.click(await screen.findByRole("button", { name: "保存内部 API 凭据" }));
  expect(await screen.findByText("内部 API 凭据已保存")).toBeVisible();
  expect(inputs("update").at(-1)).toEqual({ clientCode, data: { clientSecret: "explicit-new-secret" } });
  await act(async () => message.destroy());
  await save();
  expect(await screen.findByText("无需修改")).toBeVisible();
  await waitFor(() => expect(inputs("detail")).toHaveLength(4));

  await changeStatus("维护中");
  expect(await screen.findByText("全局状态已更新")).toBeVisible();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await waitFor(() => expect(inputs("detail")).toHaveLength(5));
  await act(async () => message.destroy());
  await changeStatus("停用");
  expect(inputs("updateStatus")).toHaveLength(1);
  await confirmModal("更新应用全局状态？");
  expect(await screen.findByText("无需修改")).toBeVisible();
  expect(screen.queryByText("全局状态已更新")).not.toBeInTheDocument();
  await waitFor(() => expect(inputs("detail")).toHaveLength(6));
  await changeStatus("停用");
  await confirmModal("更新应用全局状态？");
  expect(await screen.findByText("全局状态已更新")).toBeVisible();
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "全局状态" }).closest(".ant-select")).toHaveTextContent("停用"),
  );
  expect(await statusSubmit()).toBeDisabled();
  expect(inputs("updateStatus")).toEqual(
    [ClientStatus.Maintenance, ClientStatus.Disable, ClientStatus.Disable].map((status) => ({ clientCode, status })),
  );
  expect(inputs("detail")).toHaveLength(7);
  await act(async () => router.navigate("/clients"));
  await waitFor(() => expect(router.state.location.pathname).toBe("/clients"));
  expect(screen.queryByText("放弃未保存的修改？")).not.toBeInTheDocument();
});

it("keeps a Role-blocked Client editable without a success toast or stale read", async () => {
  const blocked = "应用仍存在未删除的角色，请先处理角色分配并删除角色后再删除应用";
  const rpc = mockAdminRpc({
    "admin.client.delete": () => rpcFailure(409, DirectoryErrorCode.ClientHasRole, blocked),
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const { router } = renderEditor();
  fireEvent.click(await screen.findByRole("button", { name: "删除应用" }));
  expect(rpc.collectMutationRequests()).toEqual([]);
  await confirmModal("删除应用 IAM 管理后台？");
  expect(await screen.findByText(blocked)).toBeVisible();
  expect(screen.queryByText("已删除", { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByText(/应用已删除，但终止会话失败/)).not.toBeInTheDocument();
  expect(screen.getByLabelText("应用名称")).toBeEnabled();
  expect(router.state.location.pathname).toBe("/clients/iam-admin/edit");
  expect(rpc.requests.filter(({ procedure }) => procedure === "admin.client.detail")).toHaveLength(1);
  expect(rpc.collectMutationRequests()).toMatchObject([
    { procedure: "admin.client.delete", input: { clientCode: "iam-admin" } },
  ]);
});
