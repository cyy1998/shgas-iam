import { expect, mock, test } from "bun:test";
import { createWechatQrMobileUseCase } from "@backend/identity/authentication/wechat-qr";
import { createPublicSourceResolver } from "@backend/surfaces/auth/routes/open/public-source";
import {
  createWechatQrDesktopRouter,
  createWechatQrMobileRouter,
  type InspectWechatQrContinuation,
} from "@backend/surfaces/auth/routes/sso/wechat-qr.http";

const ssoOrigin = "https://sso.example.test";
const mobileOrigin = "https://sso.example.test:8443";
const requestId = "a".repeat(48);
const flowId = "b".repeat(48);
const proof = "confirmation-proof";
const untrustedName = '<b title="example">App & Company</b>';
const untrustedDevice = "<phone>";

function unreachable(): never {
  throw new Error("Unexpected QR operation");
}

function desktopFixture() {
  const inspect = mock<InspectWechatQrContinuation>(async () => ({
    browser: { protocol: "custom_sso", continuation: "continuation", browserBinding: "browser" },
    clientCode: "app",
    clientName: "Application",
    expiresAt: Date.now() + 60_000,
    decision: "login",
    createClaimedPrincipalSession: unreachable,
  }));
  const startDesktop = mock(async () => ({
    requestId,
    expiresAt: Date.now() + 60_000,
    mobileUrl: `${mobileOrigin}/sso/wechat-qr/mobile/${requestId}`,
  }));
  const authorize = mock(async () => ({ kind: "restart" as const }));
  const router = createWechatQrDesktopRouter({
    inspect,
    qr: { startDesktop },
    state: { readDesktop: unreachable },
    ssoOrigin,
    cookieSecure: true,
    complete: { execute: unreachable },
    binding: {
      authorize,
      bind: unreachable,
      sendSms: unreachable,
      verifyPassword: unreachable,
      verifySms: unreachable,
    },
    publicSourceIp: createPublicSourceResolver([]),
  });
  return { router, inspect, startDesktop, authorize };
}

function mobileFixture(brandName?: string) {
  const decideMobile = mock(async () => true);
  const router = createWechatQrMobileRouter(
    {
      publicOrigin: mobileOrigin,
      startMobile: unreachable,
      finishMobile: unreachable,
      readConfirmation: async () => ({
        requestId,
        identity: { kind: "member", wxId: "member" },
        applicationName: untrustedName,
        device: untrustedDevice,
      }),
      decideMobile,
    },
    brandName,
  );
  const cookie = `__Host-wecom_confirm_${flowId}=${proof}`;
  function decide(headers: HeadersInit, body = `flow=${flowId}&action=confirm`) {
    const requestHeaders = new Headers(headers);
    requestHeaders.set("Cookie", cookie);
    requestHeaders.set("Content-Type", "application/x-www-form-urlencoded");
    return router.request(`${mobileOrigin}/decision`, { method: "POST", headers: requestHeaders, body });
  }
  return { router, cookie, decide, decideMobile };
}

test("desktop POSTs reject mismatched origins and cross-site requests before inspecting the continuation", async () => {
  const { router, inspect, startDesktop } = desktopFixture();
  for (const headers of [
    new Headers({ Origin: mobileOrigin }),
    new Headers({ Origin: "null" }),
    new Headers({ Origin: ssoOrigin, "Sec-Fetch-Site": "cross-site" }),
  ]) {
    const response = await router.request(`${ssoOrigin}/`, { method: "POST", headers });
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  }
  expect(inspect).not.toHaveBeenCalled();
  expect(startDesktop).not.toHaveBeenCalled();

  const accepted = await router.request(`${ssoOrigin}/`, { method: "POST", headers: { Origin: ssoOrigin } });
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toMatchObject({ data: { decision: "scan", requestId } });
});

test("mobile decisions reject cross-origin requests and accept a no-referrer form origin", async () => {
  const { decide, decideMobile } = mobileFixture();
  for (const headers of [
    new Headers({ Origin: ssoOrigin }),
    new Headers({ Origin: mobileOrigin, "Sec-Fetch-Site": "cross-site" }),
    new Headers({ Origin: "null", "Sec-Fetch-Site": "cross-site" }),
  ]) {
    const response = await decide(headers);
    expect(response.status).toBe(400);
    expect(response.headers.getSetCookie()).toEqual([]);
  }
  expect(decideMobile).not.toHaveBeenCalled();

  for (const Origin of [mobileOrigin, "null"]) {
    const accepted = await decide({ Origin });
    expect(accepted.status).toBe(200);
  }
  expect(decideMobile).toHaveBeenCalledTimes(2);
  expect(decideMobile).toHaveBeenCalledWith({ flowId, proof, action: "confirm" });
});

test("mobile confirmation escapes app, device and brand names and sends a restrictive CSP", async () => {
  const brandName = "Example <IAM> & Co";
  const { router, cookie } = mobileFixture(brandName);
  const response = await router.request(`${mobileOrigin}/confirm/${flowId}`, { headers: { Cookie: cookie } });
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toStartWith("text/html");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  const html = await response.text();
  expect(html).toContain("&lt;b title=&quot;example&quot;&gt;App &amp; Company&lt;/b&gt;");
  expect(html).toContain("&lt;phone&gt;");
  expect(html).toContain("<title>确认企业微信登录 · Example &lt;IAM&gt; &amp; Co</title>");
  expect(html).not.toContain(untrustedName);
  expect(html).not.toContain(untrustedDevice);
  expect(html).not.toContain(brandName);
});

test("starts mobile authorization at the configured OAuth endpoint", async () => {
  const callbackUrl = `${mobileOrigin}/sso/wechat-qr/mobile/callback`;
  const qr = createWechatQrMobileUseCase({
    config: {
      corpId: "test-corp",
      agentId: "123",
      callbackUrl,
      oauthAuthorizeUrl: "https://wechat.example.test/oauth",
    },
    state: {
      startAuthorization: async () => ({ state: flowId, proof }),
      consumeAuthorization: unreachable,
      prepareConfirmation: unreachable,
      readConfirmation: unreachable,
      decide: unreachable,
    },
    directory: { findRegisteredMember: unreachable, findRegisteredExternalIdentity: unreachable },
    wechat: { getQrIdentity: unreachable },
  });
  const response = await createWechatQrMobileRouter(qr).request(`${mobileOrigin}/${requestId}`);

  expect(response.status).toBe(302);
  const url = new URL(response.headers.get("Location") ?? "");
  expect(url.origin).toBe("https://wechat.example.test");
  expect(url.pathname).toBe("/oauth");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    appid: "test-corp",
    agentid: "123",
    redirect_uri: callbackUrl,
    response_type: "code",
    scope: "snsapi_base",
    state: flowId,
  });
  expect(url.hash).toBe("#wechat_redirect");
});

test("desktop binding routes enforce their body limit before reading session state", async () => {
  const { router, inspect, authorize } = desktopFixture();
  for (const route of ["bind/password", "bind/sms/send", "bind/sms"]) {
    const response = await router.request(`${ssoOrigin}/${requestId}/${route}`, {
      method: "POST",
      headers: { Origin: ssoOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ padding: "x".repeat(12_288) }),
    });
    expect(response.status).toBe(413);
  }
  expect(inspect).not.toHaveBeenCalled();
  expect(authorize).not.toHaveBeenCalled();

  const accepted = await router.request(`${ssoOrigin}/${requestId}/bind/password`, {
    method: "POST",
    headers: { Origin: ssoOrigin, "Content-Type": "application/json" },
    body: "{}",
  });
  expect(accepted.status).toBe(200);
  expect(authorize).toHaveBeenCalledTimes(1);
});

test("mobile decisions reject oversized form bodies before consuming the proof", async () => {
  const { decide, decideMobile } = mobileFixture();
  const response = await decide({ Origin: mobileOrigin }, `flow=${flowId}&action=confirm&padding=${"x".repeat(1024)}`);
  expect(response.ok).toBe(false);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(decideMobile).not.toHaveBeenCalled();
});
