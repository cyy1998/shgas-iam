import * as navigation from "@sso/utils/navigation";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { server } from "../../../test/mocks/server";
import { registerMswLifecycle } from "../../../test/setup-msw";
import { restoreLoginRedirectState } from "../../utils/url";
import { request, requestRaw } from "../request";

describe("request credentials", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends credentials: include for request and requestRaw", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ code: 200, data: true }), { status: 200 }));

    await request("/auth/account/password", { method: "POST" });
    await requestRaw("/sso/user-info");

    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("/auth/account/password"),
      expect.objectContaining({ credentials: "include" }),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("/sso/user-info"),
      expect.objectContaining({ credentials: "include" }),
    );
  });
});

describe("request retry metadata", () => {
  it("preserves the server retry delay on a failed SMS request", async () => {
    server.use(
      http.post("*/api/iam/auth/sms/send", () =>
        HttpResponse.json(
          { code: "SMS.COOLDOWN", message: "稍后重试", data: null },
          { status: 429, headers: { "Retry-After": "37" } },
        ),
      ),
    );
    const failure = await request("/auth/sms/send", {
      method: "POST",
    }).catch((error) => error);
    expect(failure).toMatchObject({
      code: "SMS.COOLDOWN",
      retryAfterSeconds: 37,
    });
  });
});

registerMswLifecycle();

describe("request auth redirect", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/portal/userInfo");
    server.use(
      http.get("*/api/iam/sso/user-info", () =>
        HttpResponse.json({ code: 401, message: "未登录", data: null }, { status: 401 }),
      ),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function requestAuthorization() {
    const replace = vi.spyOn(navigation, "replaceBrowserLocation").mockImplementation(() => {});
    void request("/sso/user-info");
    await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    return new URL(replace.mock.calls[0][0], window.location.origin);
  }

  async function preserveContinuation() {
    const historyLength = window.history.length;
    void request("/sso/user-info");
    await vi.waitFor(() => {
      expect(window.location.pathname).toBe("/portal/login");
    });
    expect(window.history.length).toBe(historyLength);
  }

  it("starts the SSO flow when the user info page returns 401", async () => {
    const authorization = await requestAuthorization();
    expect(authorization.pathname + authorization.search).toBe(
      "/sso/authorize?client=iam&redirectUrl=http%3A%2F%2Flocalhost%3A3000%2Fportal%2FuserInfo",
    );
  });

  it("moves a first-party page query and hash into state", async () => {
    window.history.pushState({}, "", "/portal/userInfo?tab=启用#profile");

    const loginUrl = await requestAuthorization();
    expect(loginUrl.pathname).toBe("/sso/authorize");
    expect(loginUrl.searchParams.get("redirectUrl")).toBe("http://localhost:3000/portal/userInfo");
    expect(loginUrl.searchParams.get("state")).toBe("iam-first-party-navigation:v1:?tab=%E5%90%AF%E7%94%A8#profile");
    expect(loginUrl.searchParams.has("tab")).toBe(false);

    const callbackUrl = new URL(loginUrl.searchParams.get("redirectUrl") ?? "");
    callbackUrl.searchParams.set("state", loginUrl.searchParams.get("state") ?? "");
    const replaceState = vi.fn();
    const eventTarget = { dispatchEvent: vi.fn() };
    expect(
      restoreLoginRedirectState(
        callbackUrl.toString(),
        {
          state: null,
          replaceState,
        },
        eventTarget,
      ),
    ).toBe(true);
    expect(replaceState).toHaveBeenCalledWith(null, "", "/portal/userInfo?tab=%E5%90%AF%E7%94%A8#profile");
    expect(eventTarget.dispatchEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "popstate",
        state: null,
      }),
    );
  });

  it.each([
    "?client=iam-admin&redirectUrl=https%3A%2F%2Fadmin.example.test%2Fusers",
    `?oidcReturn=${"a".repeat(43)}&ssoReturn=${"b".repeat(43)}`,
    `?oidcReturn=${"a".repeat(43)}&ssoReturn=`,
    `?ssoReturn=${"b".repeat(43)}&oidcReturn=`,
    "?oidcReturn=",
    "?ssoReturn=malformed",
  ])("starts a new first-party authorization for an unusable context %s", async (query) => {
    window.history.pushState({}, "", `/portal/userInfo${query}`);

    const authorization = await requestAuthorization();
    expect(authorization.pathname).toBe("/sso/authorize");
    expect(Object.fromEntries(authorization.searchParams)).toEqual({
      client: "iam",
      redirectUrl: "http://localhost:3000/portal/userInfo",
      state: `iam-first-party-navigation:v1:${query}`,
    });
  });

  it.each(["oidcReturn", "ssoReturn"])("preserves only the existing %s", async (parameter) => {
    const query = `${parameter}=${"a".repeat(43)}`;
    window.history.pushState({}, "", `/portal/userInfo?${query}&client=unrelated`);

    await preserveContinuation();

    expect(window.location.pathname + window.location.search).toBe(`/portal/login?${query}`);
  });

  it("starts authorization at the configured endpoint after a 401", async () => {
    vi.stubEnv("IAM_SSO_WEB_SSO_AUTHORIZE_URL", "https://login.example/custom/authorize");
    vi.resetModules();
    const browserNavigation = await import("@sso/utils/navigation");
    const replace = vi.spyOn(browserNavigation, "replaceBrowserLocation").mockImplementation(() => {});
    const { request: configuredRequest } = await import("../request");

    void configuredRequest("/sso/user-info");

    await vi.waitFor(() => {
      expect(replace).toHaveBeenCalledWith(
        "https://login.example/custom/authorize?client=iam&redirectUrl=http%3A%2F%2Flocalhost%3A3000%2Fportal%2FuserInfo",
      );
    });
  });
});
