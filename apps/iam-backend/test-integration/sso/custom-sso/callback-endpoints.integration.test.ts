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

test("the old IAM callback is absent and exchange rejects a deregistered callback", async () => {
  const f = await fixture();
  try {
    const response = await f.authorize({ callbackUrl: gatewayCallback });
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location")!);
    const code = location.searchParams.get("code")!;
    expect((await f.request(`/sso/callback${location.search}`)).status).toBe(404);
    f.configure([appCallback]);

    const exchange = await f.exchange(code, undefined, undefined, redirectUrl);
    expect(exchange.status).toBe(400);
    expect(exchange.headers.get("X-IAM-Code-Consumption")).toBe("not_attempted");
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
