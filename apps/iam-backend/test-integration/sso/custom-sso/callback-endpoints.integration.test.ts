import { expect, test } from "bun:test";
import { AuthErrorCode } from "@iam/contracts-auth";
import { ClientSsoProtocol, SubjectClaim } from "@iam/contracts-core";
import { businessFixture, useSsoRedis } from "../support/sso-testkit";

const redisHarness = useSsoRedis();
const redirectUrl = "https://app.example/work";
const appCallback = "https://app.example/callback?tenant=acme";
const gatewayCallback = "https://gateway.example/sso/callback";
const state = "opaque-state";

async function fixture() {
  const f = await businessFixture(redisHarness());
  function configure(callbackEndpoints: string[]) {
    f.setClient({
      ...f.getClient(),
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackEndpoints,
        validRedirectUrls: ["https://app.example/*", "https://remote.example/*"],
        subjectClaims: [SubjectClaim.SubjectIdentifier],
      },
    });
  }
  configure([appCallback, gatewayCallback]);

  function authorize(options: { callbackUrl?: string; redirectUrl?: string; login?: boolean; state?: string } = {}) {
    const query = new URLSearchParams({ client: "app", redirectUrl: options.redirectUrl ?? redirectUrl });
    if (options.callbackUrl !== undefined) query.set("callbackUrl", options.callbackUrl);
    if (options.state !== undefined) query.set("state", options.state);
    return f.request(`/sso/authorize?${query}`, {
      ...(options.login === false ? {} : { headers: { Cookie: `global_session=${f.root}` } }),
    });
  }
  return { ...f, configure, authorize };
}

test.each([
  { callbackUrl: undefined, expected: appCallback, state: undefined },
  { callbackUrl: "https://GATEWAY.example:443/sso/callback", expected: gatewayCallback, state },
])(
  "authorization selects and preserves callback $expected through exchange",
  async ({ callbackUrl, expected, state }) => {
    const f = await fixture();
    try {
      const response = await f.authorize({ callbackUrl, state });
      expect(response.status).toBe(302);
      const location = new URL(response.headers.get("Location")!);
      const callback = new URL(expected);
      expect(location.origin + location.pathname).toBe(callback.origin + callback.pathname);
      expect(location.searchParams.get("tenant")).toBe(callback.searchParams.get("tenant"));
      expect(location.searchParams.get("state")).toBe(state ?? null);
      expect(location.searchParams.get("redirectUrl")).toBe(redirectUrl);
      expect(location.searchParams.get("token")).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
      const code = location.searchParams.get("code")!;

      const exchanged = await f.exchange(code, undefined, undefined, redirectUrl);
      expect(exchanged.status).toBe(200);
      expect(exchanged.headers.getSetCookie()).toEqual([]);
      const result = await exchanged.json();
      expect(result.data).toEqual({
        sid: expect.any(String),
        ttl: expect.any(Number),
        subject: { version: 5, subjectIdentifier: f.subjectIdentifier },
        ...(state === undefined ? {} : { state }),
      });
      expect((await f.exchange(code, undefined, undefined, redirectUrl)).status).toBe(400);
    } finally {
      await f.close();
    }
  },
);

test("authorization rejects ambiguous, missing and unregistered callback choices with 400", async () => {
  const f = await fixture();
  try {
    const missing = await f.authorize({ redirectUrl: "https://remote.example/work" });
    const unregistered = await f.authorize({ callbackUrl: "https://app.example/callback?tenant=other" });
    f.configure([appCallback, "https://app.example/alternate"]);
    const ambiguous = await f.authorize();
    for (const response of [missing, unregistered, ambiguous]) {
      expect(response.status).toBe(400);
      expect(response.headers.get("Location")).toBeNull();
      expect(await response.json()).toMatchObject({ code: AuthErrorCode.InvalidRedirectUri });
    }

    const explicit = await f.authorize({ callbackUrl: appCallback });
    expect(explicit.status).toBe(302);
    expect(new URL(explicit.headers.get("Location")!).pathname).toBe("/callback");
  } finally {
    await f.close();
  }
});

test("prompt=none returns login_required to the application and preserves a valid root", async () => {
  const f = await fixture();
  try {
    const destination = `${redirectUrl}?view=orders#tab`;
    const query = new URLSearchParams({
      client: "app",
      redirectUrl: destination,
      callbackUrl: gatewayCallback,
      prompt: "none",
      max_age: "0",
    });
    for (const [token, expectedState] of [
      [undefined, undefined],
      [`us_${"z".repeat(43)}`, state],
      [f.root, state],
    ]) {
      if (expectedState !== undefined) query.set("state", expectedState);
      const response = await f.request(`/sso/authorize?${query}`, {
        headers: token === undefined ? {} : { Cookie: `global_session=${token}` },
      });
      expect(response.status).toBe(302);
      const expected = new URL(destination);
      expected.searchParams.set("error", "login_required");
      if (expectedState !== undefined) expected.searchParams.set("state", expectedState);
      expect(response.headers.get("Location")).toBe(expected.href);
      const cookies = response.headers.getSetCookie();
      if (token !== undefined && token !== f.root) {
        expect(cookies).toHaveLength(1);
        expect(cookies[0]).toContain("global_session=;");
        expect(cookies[0]).toContain("Max-Age=0");
      } else {
        expect(cookies).toEqual([]);
      }
    }

    query.set("max_age", "60");
    const silent = await f.request(`/sso/authorize?${query}`, {
      headers: { Cookie: `global_session=${f.root}` },
    });
    expect(silent.status).toBe(302);
    const callback = new URL(silent.headers.get("Location") ?? "");
    expect(callback.origin + callback.pathname).toBe(gatewayCallback);
    expect(callback.searchParams.get("state")).toBe(state);
    expect(callback.searchParams.get("code")).toBeTruthy();
  } finally {
    await f.close();
  }
});

test("the old IAM callback is absent and exchange rejects a deregistered callback", async () => {
  const f = await fixture();
  try {
    const response = await f.authorize({ callbackUrl: gatewayCallback });
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location")!);
    const code = location.searchParams.get("code")!;
    const target = await f.target(code);
    expect((await f.request(`/sso/callback${location.search}`)).status).toBe(404);
    f.configure([appCallback]);

    const exchange = await f.exchange(code, undefined, undefined, redirectUrl);
    expect(exchange.status).toBe(400);
    expect(exchange.headers.get("X-IAM-Code-Consumption")).toBe("consumed");
    expect(exchange.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
    expect(await f.codes.inspectCode("app", code)).toBeNull();
    expect((await f.scope.inspect(target)).record?.state).toBe("active");
    expect(await f.codes.tokenInventory()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("resume stops before sending state or a Code to a deregistered callback", async () => {
  const f = await fixture();
  try {
    const response = await f.authorize({ callbackUrl: gatewayCallback, login: false, state });
    expect(response.status).toBe(302);
    const login = new URL(response.headers.get("Location")!, "https://iam.example");
    const binding = response.headers.getSetCookie()[0]?.split(";")[0];
    expect(binding).toStartWith("custom_sso_continuation=");
    f.configure([appCallback]);

    const resume = await f.request(`/sso/resume${login.search}`, {
      headers: { Cookie: `global_session=${f.root}; ${binding}` },
    });
    expect(resume.status).toBe(400);
    expect(resume.headers.get("Location")).toBeNull();
  } finally {
    await f.close();
  }
});
