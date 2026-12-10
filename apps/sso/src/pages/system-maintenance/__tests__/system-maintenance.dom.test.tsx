import { ClientStatus, CommonErrorCode } from "@iam/contracts-core";
import * as navigation from "@sso/utils/navigation";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { ok, serviceFailure } from "~sso/test/mocks/auth";
import { server } from "~sso/test/mocks/server";
import { screen, waitFor } from "~sso/test/render";
import { registerSsoAppLifecycle, renderSsoApp } from "~sso/test/render-app";
import { registerMswLifecycle } from "~sso/test/setup-msw";

registerMswLifecycle();
registerSsoAppLifecycle();

const retryButton = () => screen.findByRole("button", { name: /刷新重试/u });

it.each([
  { client: "business" },
  { client: "business", redirectUrl: "javascript:alert(1)" },
  { client: "business", redirectUrl: "JAVASCRIPT:alert(1)" },
  { client: "business", redirectUrl: "data:text/html,test" },
  { client: "business", redirectUrl: "//evil.example/" },
  { client: "business", redirectUrl: "http://user:pass@localhost:3000/" },
  { redirectUrl: "https://evil.example/path" },
])("shows recovery guidance for an unavailable or unsafe retry target %j", async ({ client, redirectUrl }) => {
  const assign = vi.spyOn(navigation, "assignBrowserLocation").mockImplementation(() => {});
  const query = new URLSearchParams({
    ...(client === undefined ? {} : { client }),
    ...(redirectUrl === undefined ? {} : { redirectUrl }),
  });
  const { user } = renderSsoApp(`/portal/systemMaintenance?${query}`);
  const originalUrl = window.location.href;

  await user.click(await retryButton());

  expect(await screen.findByText(/请从业务系统重新发起登录/u)).toBeVisible();
  expect(assign).not.toHaveBeenCalled();
  expect(window.location.href).toBe(originalUrl);
});

it.each(["/portal/home", "http://localhost:3000/portal/home"])(
  "retries the same-origin target %s",
  async (redirectUrl) => {
    const assign = vi.spyOn(navigation, "assignBrowserLocation").mockImplementation(() => {});
    const { user } = renderSsoApp(`/portal/systemMaintenance?${new URLSearchParams({ redirectUrl })}`);

    await user.click(await retryButton());

    expect(assign).toHaveBeenCalledExactlyOnceWith("http://localhost:3000/portal/home");
  },
);

it.each([
  {
    response: () => serviceFailure(503, CommonErrorCode.InternalError, "暂时无法查询业务系统状态"),
    message: "暂时无法查询业务系统状态",
  },
  {
    response: () => HttpResponse.error(),
    message: "暂时无法检查维护状态，请重试",
  },
  {
    response: () => new HttpResponse(null, { status: 401, headers: { "forbidden-reason": "maintenance" } }),
    message: "业务系统维护中，请稍后重试",
  },
])("allows another retry after a failed status check ($message)", async ({ response, message }) => {
  const assign = vi.spyOn(navigation, "assignBrowserLocation").mockImplementation(() => {});
  let attempts = 0;
  server.use(
    http.get("*/api/iam/auth/client/status", () => {
      attempts++;
      return attempts === 1 ? response() : ok({ status: ClientStatus.Enable });
    }),
  );
  const { user } = renderSsoApp("/portal/systemMaintenance?client=business&redirectUrl=%2Fportal%2Fhome");
  const retry = await retryButton();

  await user.click(retry);

  expect(await screen.findByText(message)).toBeVisible();
  expect(assign).not.toHaveBeenCalled();
  expect(retry).toBeEnabled();

  await user.click(retry);

  await waitFor(() => expect(assign).toHaveBeenCalledOnce());
  expect(attempts).toBe(2);
});

it("preserves the Client from a maintenance response and retries a business URL through authorization", async () => {
  const assign = vi.spyOn(navigation, "assignBrowserLocation").mockImplementation(() => {});
  const requestedClients: (string | null)[] = [];
  server.use(
    http.get(
      "*/api/iam/sso/user-info",
      () => new HttpResponse(null, { status: 401, headers: { "forbidden-reason": "maintenance" } }),
    ),
    http.get("*/api/iam/auth/client/status", ({ request }) => {
      requestedClients.push(new URL(request.url).searchParams.get("clientCode"));
      return ok({ status: ClientStatus.Enable });
    }),
  );
  const client = "legacy:app/中文";
  const redirectUrl = "https://business.example/path";
  const { user } = renderSsoApp(`/portal/userInfo?${new URLSearchParams({ client, redirectUrl })}`);

  await user.click(await retryButton());

  await waitFor(() =>
    expect(assign).toHaveBeenCalledExactlyOnceWith(
      "/sso/authorize?client=legacy%3Aapp%2F%E4%B8%AD%E6%96%87&redirectUrl=https%3A%2F%2Fbusiness.example%2Fpath",
    ),
  );
  expect(requestedClients).toEqual([client]);
});
