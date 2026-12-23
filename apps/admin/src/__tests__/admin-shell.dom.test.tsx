import { buildLoginRedirectUrl } from "@admin/domain/auth-redirect";
import * as auth from "@admin/utils/auth";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { currentAdminUser, currentHrAdminUser, hrAdminCapabilitySummary } from "~admin/test/mocks/fixtures";
import { mockAdminRpc, mockCurrentAdminUser, rpcFailure } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { act, screen, waitFor, within } from "~admin/test/render";
import { registerAdminAppLifecycle, renderAdminApp } from "~admin/test/render-app";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();
registerAdminAppLifecycle();

const emptyCapabilities = { ...hrAdminCapabilitySummary, visibleModules: [] };

it("routes unavailable links to forbidden and omits the retired system-log item", async () => {
  server.use(mockCurrentAdminUser(), mockAdminRpc().handler);
  const { router } = renderAdminApp("/iam-admin/unknown");
  await screen.findByText("当前页面无权访问或不存在");
  expect(router.state.location.pathname).toBe("/iam-admin/403");
  await act(async () => router.navigate("/system-logs"));
  await waitFor(() => expect(router.state.location.pathname).toBe("/iam-admin/403"));
  const destinations = within(await screen.findByRole("menu"))
    .getAllByRole("link")
    .map((link) => link.getAttribute("href"));
  expect(destinations).toContain("/iam-admin/audit-logs");
  expect(destinations).toContain("/iam-admin/system-config");
  expect(destinations).not.toContain("/iam-admin/system-logs");
});

it("hides the system configuration menu and blocks direct access for HR", async () => {
  const { handler, requests } = mockAdminRpc({
    "admin.authorization.capabilitySummary": () => hrAdminCapabilitySummary,
  });
  server.use(mockCurrentAdminUser(currentHrAdminUser), handler);
  renderAdminApp("/iam-admin/system-config");

  expect(await screen.findByText("抱歉，你无权访问该页面")).toBeVisible();
  expect(within(screen.getByRole("menu")).queryByRole("link", { name: "系统配置" })).not.toBeInTheDocument();
  expect(requests.map(({ procedure }) => procedure)).toEqual(["admin.authorization.capabilitySummary"]);
});

it("returns from a missing page to the first accessible module in registry order", async () => {
  const { handler, requests } = mockAdminRpc({
    "admin.authorization.capabilitySummary": () => ({
      ...hrAdminCapabilitySummary,
      visibleModules: ["client", "position"],
    }),
  });
  server.use(mockCurrentAdminUser(), handler);
  const { router, user } = renderAdminApp("/iam-admin/unknown");
  await screen.findByText("当前页面无权访问或不存在");
  expect(screen.getByRole("button", { name: "退出登录" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "返回首页" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/iam-admin/positions"));
  expect(requests.filter(({ procedure }) => procedure === "admin.authorization.capabilitySummary")).toHaveLength(1);
  expect(requests.some(({ procedure }) => procedure === "admin.user.search")).toBe(false);
});

it("opens users from the index when it is accessible", async () => {
  server.use(mockCurrentAdminUser(), mockAdminRpc().handler);
  const { router } = renderAdminApp("/iam-admin/");
  await waitFor(() => expect(router.state.location.pathname).toBe("/iam-admin/users"));
});

it("keeps an account with no visible modules on the 403 page", async () => {
  server.use(
    mockCurrentAdminUser(),
    mockAdminRpc({ "admin.authorization.capabilitySummary": () => emptyCapabilities }).handler,
  );
  const { router } = renderAdminApp("/iam-admin/");
  await screen.findByRole("button", { name: "退出登录" });
  expect(router.state.location.pathname).toBe("/iam-admin/403");
  expect(screen.queryByRole("button", { name: "返回首页" })).not.toBeInTheDocument();
});

it("retries a transient session failure on the original route before loading protected data", async () => {
  const retry = Promise.withResolvers<void>();
  const { handler, requests } = mockAdminRpc();
  let userInfoRequests = 0;
  server.use(
    http.get("*/api/iam/sso/user-info", async () => {
      userInfoRequests += 1;
      if (userInfoRequests === 1) return new HttpResponse(null, { status: 503 });
      await retry.promise;
      return HttpResponse.json({ code: 200, data: currentAdminUser });
    }),
    handler,
  );
  const { router, user } = renderAdminApp("/iam-admin/users");
  await screen.findByText("加载登录状态失败");
  expect(router.state.location.pathname).toBe("/iam-admin/users");
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  expect(requests).toEqual([]);

  const button = screen.getByRole("button", { name: /重\s*试/ });
  try {
    await user.click(button);
    await waitFor(() => expect(userInfoRequests).toBe(2));
    expect(requests).toEqual([]);
  } finally {
    retry.resolve();
  }
  await screen.findByRole("menu");
  await waitFor(() => expect(requests.some(({ procedure }) => procedure === "admin.user.search")).toBe(true));
  await act(async () => router.navigate("/positions"));
  expect(userInfoRequests).toBe(2);
});

it.each([
  ["no visible modules", emptyCapabilities, "clients"],
  ["malformed capabilities", { visibleModules: ["client"] }, "clients"],
  ["HR access", hrAdminCapabilitySummary, "delegations"],
])("denies access with %s before issuing a management request", async (_, capabilities, module) => {
  const { handler, requests } = mockAdminRpc({ "admin.authorization.capabilitySummary": () => capabilities });
  server.use(mockCurrentAdminUser(currentHrAdminUser), handler);
  const { router } = renderAdminApp(`/iam-admin/${module}`);
  await screen.findByText(module === "delegations" ? "抱歉，你无权访问该页面" : "无访问权限");
  expect(router.state.location.pathname).toBe(module === "delegations" ? "/iam-admin/delegations" : "/iam-admin/403");
  expect(requests.map(({ procedure }) => procedure)).toEqual(["admin.authorization.capabilitySummary"]);
  expect(screen.queryByRole("button", { name: "新建委托" })).not.toBeInTheDocument();
});

it("keeps management requests blocked during and after a failed capability load", async () => {
  const gate = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  const { handler, requests } = mockAdminRpc({
    "admin.authorization.capabilitySummary": async () => {
      requested.resolve();
      await gate.promise;
      return rpcFailure(503);
    },
  });
  server.use(mockCurrentAdminUser(), handler);
  const { router } = renderAdminApp("/iam-admin/clients");
  try {
    await requested.promise;
    expect(router.state.location.pathname).toBe("/iam-admin/clients");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(requests.map(({ procedure }) => procedure)).toEqual(["admin.authorization.capabilitySummary"]);
  } finally {
    gate.resolve();
  }
  await screen.findByText("无访问权限");
  expect(router.state.location.pathname).toBe("/iam-admin/403");
  expect(requests.map(({ procedure }) => procedure)).toEqual(["admin.authorization.capabilitySummary"]);
});

it("restores a trusted callback query and hash before starting the Admin shell", async () => {
  server.use(mockCurrentAdminUser(), mockAdminRpc().handler);
  const params = new URLSearchParams({
    state: "iam-first-party-navigation:v1:?tab=enabled#details",
  });
  const { router } = renderAdminApp(`/iam-admin/users?${params}`, { restoreCallback: true });
  await screen.findByRole("menu");
  expect(router.state.location).toMatchObject({
    pathname: "/iam-admin/users",
    search: "?tab=enabled",
    hash: "#details",
  });
});

it("sends an unauthenticated entry to SSO with the exact destination and state", async () => {
  const redirect = vi.spyOn(auth, "redirectToLogin").mockImplementation(() => {});
  const { handler, requests } = mockAdminRpc();
  server.use(
    http.get("*/api/iam/sso/user-info", () => new HttpResponse(null, { status: 401 })),
    handler,
  );
  try {
    renderAdminApp("/iam-admin/users?tab=enabled#details");
    await waitFor(() => expect(redirect).toHaveBeenCalledTimes(1));
    const target = new URL(buildLoginRedirectUrl(location.href), location.origin);
    expect(target.pathname).toBe("/sso/authorize");
    expect(Object.fromEntries(target.searchParams)).toEqual({
      client: "iam-admin",
      redirectUrl: `${location.origin}/iam-admin/users`,
      state: "iam-first-party-navigation:v1:?tab=enabled#details",
    });
    expect(requests).toEqual([]);
  } finally {
    redirect.mockRestore();
  }
});

function contents() {
  return within(screen.getByRole("navigation", { name: "说明书目录" }));
}

function chapter(id: string) {
  const href = `/iam-admin/help/hr-admin#${id}`;
  const link = contents()
    .getAllByRole("link")
    .find((element) => element.getAttribute("href") === href);
  if (!link) throw new Error(`No link for chapter ${id}`);
  return link;
}

it("keeps the help chapter through return, back navigation, and remount", async () => {
  server.use(
    mockCurrentAdminUser(currentHrAdminUser),
    mockAdminRpc({ "admin.authorization.capabilitySummary": () => hrAdminCapabilitySummary }).handler,
  );
  const app = renderAdminApp("/iam-admin/users");
  await app.user.click(await screen.findByRole("link", { name: "使用帮助" }));
  await screen.findByRole("navigation", { name: "说明书目录" });
  expect(app.router.state.location.pathname).toBe("/iam-admin/help/hr-admin");
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  await app.user.click(chapter("transfer"));
  expect(chapter("transfer")).toHaveAttribute("aria-current", "page");

  const operationLink = within(screen.getByRole("article")).getByRole("link", { name: /雇佣关系.*新标签页/ });
  expect(operationLink).toHaveAttribute("href", "/iam-admin/employments");
  expect(operationLink).toHaveAttribute("target", "_blank");

  await app.user.click(screen.getByRole("link", { name: "返回管理后台" }));
  await screen.findByRole("menu");
  expect(app.router.state.location.pathname).toBe("/iam-admin/users");
  await act(async () => app.router.navigate(-1));
  expect(chapter("transfer")).toHaveAttribute("aria-current", "page");
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  app.unmount();

  const reopened = renderAdminApp("/iam-admin/help/hr-admin#transfer");
  await screen.findByRole("navigation", { name: "说明书目录" });
  expect(chapter("transfer")).toHaveAttribute("aria-current", "page");
  await reopened.user.click(chapter("resignation"));
  await act(async () => reopened.router.navigate(-1));
  expect(chapter("transfer")).toHaveAttribute("aria-current", "page");
});

it.each([emptyCapabilities, rpcFailure(503)])(
  "allows standalone help even when management is denied",
  async (result) => {
    const { handler, requests } = mockAdminRpc({ "admin.authorization.capabilitySummary": () => result });
    server.use(mockCurrentAdminUser(), handler);
    const { router, user } = renderAdminApp("/iam-admin/help/hr-admin#organizations");
    await screen.findByRole("navigation", { name: "说明书目录" });
    expect(chapter("organizations")).toHaveAttribute("aria-current", "page");
    await user.click(chapter("users"));
    expect(chapter("users")).toHaveAttribute("aria-current", "page");
    await act(async () => router.navigate("/users"));
    await screen.findByText("无访问权限");
    expect(router.state.location.pathname).toBe("/iam-admin/403");
    expect(requests.every(({ procedure }) => procedure === "admin.authorization.capabilitySummary")).toBe(true);
  },
);
