import type { ClientSearchParams } from "@admin/services/client";
import type { ClientSsoDetail } from "@admin/services/client-sso";
import { ApiErrorCode, ClientSsoProtocol, ClientStatus } from "@iam/contracts";
import { message } from "antd";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import { adminClientDetail, adminClientSearchResult } from "~admin/test/mocks/fixtures";
import { mockAdminRpc, mockCurrentAdminUser, mutationCommitted } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { act, fireEvent, screen, waitFor, within } from "~admin/test/render";
import { registerAdminAppLifecycle, renderAdminApp } from "~admin/test/render-app";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();
registerAdminAppLifecycle();

const listPath = "/iam-admin/clients";
const editPath = `${listPath}/iam-admin/edit`;
const defaultSso: ClientSsoDetail = {
  ...adminClientDetail,
  ssoConfig: null,
  allowedActions: { save: true, selectProtocol: true, setEnabled: true, rotateSecret: true, readSecret: true },
};

function fill(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
}

it("opens the unified editor from the single list edit link", async () => {
  server.use(mockCurrentAdminUser(), mockAdminRpc().handler);
  const { user, router } = renderAdminApp(listPath);
  const edit = await screen.findByRole("link", { name: "编辑" });
  expect(screen.queryByRole("link", { name: "SSO 启用" })).not.toBeInTheDocument();
  await user.click(edit);
  expect(await screen.findByRole("tab", { name: "基础信息" })).toHaveAttribute("aria-selected", "true");
  expect(router.state.location).toMatchObject({ pathname: editPath, search: "?section=basic" });
});

it.each([false, true])("opens the created editor with persisted facts (committed failure %s)", async (committed) => {
  const rpc = mockAdminRpc({
    "admin.client.create": ({ clientCode }) =>
      committed ? mutationCommitted : { changed: true, result: { ...adminClientDetail, clientCode } },
    "admin.client.detail": ({ clientCode }) => ({ ...adminClientDetail, clientCode, clientName: "新门户" }),
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const { user, router } = renderAdminApp(listPath);
  await user.click(await screen.findByRole("button", { name: /新建应用/ }));
  const dialog = within(await screen.findByRole("dialog"));
  fill(dialog.getByLabelText("应用编码"), "portal cn");
  fill(dialog.getByLabelText("应用名称"), "门户");
  fill(dialog.getByLabelText("通用应用密钥"), "basic-secret");
  await user.click(dialog.getByRole("button", { name: "创建并编辑" }));

  await screen.findByRole("tab", { name: "基础信息" });
  expect(screen.getByLabelText("应用名称")).toHaveValue("新门户");
  expect(router.state.location).toMatchObject({
    pathname: `${listPath}/portal%20cn/edit`,
    search: committed ? "?section=basic&committed=1" : "?section=basic",
  });
  if (committed) expect(screen.getByText(/详情可读不代表传播已恢复/)).toBeVisible();
  expect(rpc.collectMutationRequests().map(({ procedure }) => procedure)).toEqual(["admin.client.create"]);
  expect(rpc.requests.filter(({ procedure }) => procedure === "admin.client.detail").map(({ input }) => input)).toEqual(
    [{ clientCode: "portal cn" }],
  );
});

it("guards a credential draft across tabs, history, and closing the document", async () => {
  const rpc = mockAdminRpc({ "admin.clientSso.detail": () => defaultSso });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const { user, router } = renderAdminApp(listPath);
  await user.click(await screen.findByRole("link", { name: "编辑" }));
  fill(await screen.findByLabelText("通用应用密钥"), "unsaved-secret");

  const beforeUnload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(beforeUnload);
  expect(beforeUnload.defaultPrevented).toBe(true);

  const ssoTab = screen.getByRole("tab", { name: "SSO 配置" });
  await user.click(ssoTab);
  await screen.findByText("放弃未保存的修改？", { selector: ".ant-modal-confirm-title" });
  await user.click(screen.getByRole("button", { name: /取\s*消/ }));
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

it("validates, saves and reopens both Custom SSO callback types without retaining a discarded endpoint", async () => {
  let current = { ...defaultSso };
  const rpc = mockAdminRpc({
    "admin.clientSso.detail": () => current,
    "admin.clientSso.selectProtocol": ({ data }) => {
      current = { ...current, ssoConfig: data.config };
      return { changed: true, result: current };
    },
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const path = `${listPath}/iam-admin/sso`;
  let app = renderAdminApp(path);
  const choose = async (label: string, option: string) => {
    await app.user.click(await screen.findByLabelText(label, { exact: true }));
    await app.user.click(await screen.findByTitle(option, { exact: true }));
  };
  const save = () => app.user.click(screen.getByRole("button", { name: "保存协议及配置" }));

  await choose("SSO 协议", "Custom SSO");
  const redirects = screen.getByLabelText("Redirect URIs", { exact: true });
  await app.user.type(redirects, "https://app.test/home{Enter}");
  await screen.findByTitle("https://app.test/home");
  await save();
  expect(await screen.findAllByText("请选择回调类型")).not.toHaveLength(0);
  expect(rpc.collectMutationRequests()).toEqual([]);
  await choose("回调类型", "托管回调");
  await save();
  await waitFor(() =>
    expect(current.ssoConfig).toEqual({
      protocol: ClientSsoProtocol.CustomSso,
      callbackType: "managed",
      validRedirectUrls: ["https://app.test/home"],
      subjectClaims: ["subjectIdentifier"],
    }),
  );

  app.unmount();
  app = renderAdminApp(path);
  await screen.findByLabelText("回调类型");
  expect(screen.queryByLabelText("回调地址")).not.toBeInTheDocument();
  await choose("回调类型", "业务回调");
  fill(screen.getByLabelText("回调地址"), "https://app.test/sso/callback");
  await save();
  await waitFor(() =>
    expect(current.ssoConfig).toMatchObject({
      callbackType: "business",
      callbackEndpoint: "https://app.test/sso/callback",
    }),
  );

  app.unmount();
  app = renderAdminApp(path);
  expect(await screen.findByLabelText("回调地址")).toHaveValue("https://app.test/sso/callback");
  await choose("回调类型", "托管回调");
  await save();
  await waitFor(() => expect(current.ssoConfig).toMatchObject({ callbackType: "managed" }));
  expect(current.ssoConfig).not.toHaveProperty("callbackEndpoint");

  app.unmount();
  app = renderAdminApp(path);
  await choose("回调类型", "业务回调");
  const callback = screen.getByLabelText("回调地址");
  expect(callback).toHaveValue("");
  await act(async () => message.destroy());
  await save();
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  expect(rpc.collectMutationRequests()).toHaveLength(3);
  fill(callback, "https://app.test/new/callback");
  await save();
  await waitFor(() =>
    expect(current.ssoConfig).toMatchObject({
      callbackType: "business",
      callbackEndpoint: "https://app.test/new/callback",
    }),
  );
  expect(rpc.collectMutationRequests()).toHaveLength(4);
});

describe("Client list and basic editor", () => {
  beforeEach(() => {
    server.use(mockCurrentAdminUser(), mockAdminRpc().handler);
  });
  function success(data: unknown) {
    return HttpResponse.json([{ result: { data } }]);
  }

  function failure(status: number, serviceCode?: string) {
    return HttpResponse.json(
      [{ error: { message: "private operation details", code: -32603, data: { httpStatus: status, serviceCode } } }],
      { status },
    );
  }

  it("submits structured protocol and enable filters and displays only the matching result", async () => {
    const inputs: ClientSearchParams[] = [];
    server.use(
      http.get("*/rpc/admin.client.search", ({ request }) => {
        const batch: Record<string, ClientSearchParams> = JSON.parse(
          new URL(request.url).searchParams.get("input") ?? "{}",
        );
        const input = batch["0"];
        inputs.push(input);
        const exact = input.conditions?.exactConditions;
        return success(
          exact?.ssoProtocols?.[0] === ClientSsoProtocol.CustomSso && exact.ssoEnabled === false
            ? adminClientSearchResult
            : { result: [], total: 0 },
        );
      }),
    );
    const { user } = renderAdminApp(listPath);
    await waitFor(() => expect(inputs).toHaveLength(1));
    expect(screen.queryByText("IAM 管理后台")).not.toBeInTheDocument();
    await user.click(screen.getByRole("combobox", { name: "全局状态" }));
    await user.click(await screen.findByTitle("维护中"));
    await user.click(screen.getByRole("combobox", { name: "SSO 协议" }));
    await user.click(await screen.findByTitle("Custom SSO"));
    await user.click(screen.getByRole("combobox", { name: "SSO 启用" }));
    await user.click(await screen.findByTitle("已停用"));
    await waitFor(() =>
      expect(inputs.at(-1)).toMatchObject({
        conditions: {
          exactConditions: {
            statuses: [ClientStatus.Maintenance],
            ssoProtocols: [ClientSsoProtocol.CustomSso],
            ssoEnabled: false,
          },
        },
      }),
    );
    expect(await screen.findByText("IAM 管理后台")).toBeVisible();
    expect(within(screen.getByRole("table")).getByText("已停用")).toBeVisible();
    await user.click(screen.getByRole("button", { name: /重\s*置/ }));
    await waitFor(() => expect(inputs.at(-1)?.conditions.exactConditions).toEqual({}));
  });

  it("keeps the loading state until the actual detail request completes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get("*/rpc/admin.client.detail", async () => {
        await gate;
        return success(adminClientDetail);
      }),
    );
    renderAdminApp(`${listPath}/iam-admin/edit?section=basic`);
    try {
      expect(await screen.findByTestId("client-edit-loading")).toBeVisible();
    } finally {
      release();
    }
    expect(await screen.findByRole("tab", { name: "基础信息" })).toBeVisible();
    expect(screen.queryByTestId("client-edit-loading")).not.toBeInTheDocument();
  });

  it.each([
    [404, "应用不存在"],
    [500, "应用详情加载失败"],
  ] as const)("maps detail HTTP %s to the editor result and allows explicit recovery", async (status, title) => {
    let reads = 0;
    server.use(
      http.get("*/rpc/admin.client.detail", () => {
        reads++;
        return failure(status, status === 404 ? ApiErrorCode.ClientNotFound : undefined);
      }),
    );
    const { user, router } = renderAdminApp(`${listPath}/iam-admin/edit?section=basic`);
    expect(await screen.findByText(title)).toBeVisible();
    expect(screen.queryByRole("tab", { name: "基础信息" })).not.toBeInTheDocument();
    expect(reads).toBe(1);
    if (status === 500) {
      server.use(http.get("*/rpc/admin.client.detail", () => success(adminClientDetail)));
      await user.click(screen.getByRole("button", { name: /重\s*试/ }));
      expect(await screen.findByRole("tab", { name: "基础信息" })).toBeVisible();
    } else {
      await user.click(screen.getByRole("button", { name: "返回应用列表" }));
      await waitFor(() => expect(router.state.location.pathname).toBe("/iam-admin/clients"));
    }
  });

  it.each(["update", "delete"] as const)(
    "uses refreshed facts after a committed %s failure and keeps the repair warning without replay",
    async (operation) => {
      const reads: unknown[] = [];
      const writes: unknown[] = [];
      server.use(
        http.get("*/rpc/admin.client.detail", ({ request }) => {
          reads.push(JSON.parse(new URL(request.url).searchParams.get("input") ?? "{}"));
          if (operation === "delete" && writes.length) return failure(404, ApiErrorCode.ClientNotFound);
          return success({ ...adminClientDetail, clientName: writes.length ? "已提交的应用" : "IAM 管理后台" });
        }),
        http.post(`*/rpc/admin.client.${operation}`, async ({ request }) => {
          writes.push(await request.json());
          return failure(500, ApiErrorCode.AdminMutationCommitted);
        }),
      );
      const { user, router } = renderAdminApp(`${listPath}/iam-admin/edit?section=basic`);
      await screen.findByRole("tab", { name: "基础信息" });
      if (operation === "update") {
        await user.click(screen.getByRole("button", { name: "保存基础信息" }));
        await waitFor(() => expect(screen.getByLabelText("应用名称")).toHaveValue("已提交的应用"));
      } else {
        await user.click(screen.getByRole("button", { name: "删除应用" }));
        const dialog = await screen.findByRole("dialog");
        await user.click(within(dialog).getByRole("button", { name: /确\s*定/ }));
        expect(await screen.findByText("应用不存在")).toBeVisible();
        expect(screen.queryByRole("tab", { name: "基础信息" })).not.toBeInTheDocument();
      }
      expect(screen.getByRole("alert")).toHaveTextContent("详情可读不代表传播已恢复");
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({ "0": { clientCode: "iam-admin" } });
      expect(reads).toEqual([{ "0": { clientCode: "iam-admin" } }, { "0": { clientCode: "iam-admin" } }]);
      expect(router.state.location.pathname).toBe("/iam-admin/clients/iam-admin/edit");
    },
  );
});
