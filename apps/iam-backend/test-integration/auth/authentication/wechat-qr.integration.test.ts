import { expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mobileCodeCooldownKey } from "@backend/identity/authentication/sms-challenge";
import { createClientSnapshotRuntime } from "@backend/identity/client-snapshot";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  auditLogs,
  protocolTransientStates,
  userDocuments,
  userSessions,
  users,
  userWechatExternalBindings,
} from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient, seedUser } from "@backend/platform/db/testing/seed";
import createApp from "@backend/platform/http/core/create-app";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { createCustomSsoAuthorization, createSsoRedirectUrlValidator } from "@backend/protocols/custom-sso/sso";
import { createOidcAuthorization, OidcProtocolError } from "@backend/protocols/oidc/sso";
import { createAuthApiApp, createAuthApiComposition } from "@backend/surfaces/auth/bootstrap";
import { getWechatLoginLogPath } from "@backend/surfaces/auth/routes/sso/wechat-login-log-path";
import {
  AuthErrorCode,
  IMAGE_CAPTCHA_PROOF_HEADER,
  IMAGE_CAPTCHA_TICKET_HEADER,
  WechatQrStartResponseSchema,
} from "@iam/contracts-auth";
import { createLoginCredential } from "@iam/contracts-auth/login-credential";
import {
  ClientSsoProtocol,
  ClientStatus,
  CommonErrorCode,
  OidcClientType,
  OidcScope,
  SubjectClaim,
  UserStatus,
} from "@iam/contracts-core";
import { SYSTEM_CONFIG_DEFAULTS, type SystemConfigValueMap } from "@iam/contracts-directory";
import { eq, isNotNull, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { sm2 } from "sm-crypto";
import { setSystemConfigSection } from "../../directory/system-config/fixtures";
import { authTestEnv, expireRedisKey, seedAuthUser, ssoOrigin, useAuthRedis } from "../support/auth-testkit";

const getDatabase = useDrizzlePostgresTestHarness();
const logger = pino({ enabled: false });
const redirectUri = "https://rp.example.test/callback";
const qrMobileOrigin = "https://sso.example:8443";
const qrCallback = `${qrMobileOrigin}/sso/wechat-qr/mobile/callback`;
const password = "WeCom-fixture-2026!";
const mobile = "17721462865";
const getRedis = useAuthRedis();
const keys = sm2.generateKeyPairHex();

function cookie(response: Response, name: string) {
  const value = response.headers
    .getSetCookie()
    .find((entry) => entry.startsWith(`${name}=`))
    ?.split(";")[0];
  if (!value) throw new Error(`Expected cookie ${name}`);
  return value;
}

function sessionToken(response: Response) {
  return cookie(response, "global_session").slice("global_session=".length);
}

function required(value: string | null) {
  if (!value) throw new Error("Expected a redirect or state value");
  return value;
}

type PasswordCredentials = { username?: string; password?: string; nonce?: string };

function passwordLogin(
  auth: Pick<Awaited<ReturnType<typeof createAuthApiApp>>, "app">,
  credentials: PasswordCredentials = {},
  login?: { cookie: string; oidcReturn?: string; ssoReturn?: string },
) {
  return auth.app.request("/auth/login/password", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(login && { Cookie: login.cookie }) },
    body: JSON.stringify({
      oidcReturn: login?.oidcReturn,
      ssoReturn: login?.ssoReturn,
      credential: createLoginCredential({
        username: credentials.username ?? "test-qr-user",
        password: credentials.password ?? password,
        kid: "fixture",
        publicKey: keys.publicKey,
        now: Date.now(),
        nonce: credentials.nonce ?? randomUUID(),
      }),
    }),
  });
}

const wechatFetch: typeof fetch = Object.assign(
  async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input));
    if (url.pathname === "/cgi-bin/gettoken")
      return Response.json({ errcode: 0, access_token: "test-access-token", expires_in: 7200 });
    if (url.pathname === "/cgi-bin/auth/getuserinfo") {
      const code = required(url.searchParams.get("code"));
      if (code.startsWith("external-")) return Response.json({ errcode: 0, openid: code });
      return Response.json({ errcode: 0, userid: code.startsWith("member-") ? code : "qr-member" });
    }
    throw new Error("Unexpected WeCom API request");
  },
  { preconnect: fetch.preconnect },
);

async function createAuthWithConfirmationBarrier(
  options: Parameters<typeof createAuthApiApp>[0],
  beforeConfirmation: () => Promise<void>,
) {
  const composition = await createAuthApiComposition(options);
  const redis = composition.runtime.redis;
  const send = redis.sendCommand.bind(redis);
  spyOn(redis, "sendCommand").mockImplementation(async (command, stream) => {
    if (command.name === "eval" && command.args.at(-1) === "confirmed") await beforeConfirmation();
    return await send(command, stream);
  });
  return {
    app: createApp(composition.config, {
      logger: composition.logger,
      redactLogPath: getWechatLoginLogPath,
    }),
    close: composition.close,
  };
}

async function setup(
  protocol: "custom_sso" | "oidc",
  bindAccount: boolean,
  fixture: {
    continuationOrigin?: string;
    beforeConfirmation?: () => Promise<void>;
    continuationTtlSeconds?: number;
    environment?: NodeJS.ProcessEnv;
    humanVerification?: Partial<SystemConfigValueMap["human_verification"]>;
    smsChallenge?: Partial<SystemConfigValueMap["sms_challenge"]>;
    reauthAccount?: "same" | "different";
    maxAge?: number;
  } = {},
) {
  const {
    continuationOrigin = ssoOrigin,
    beforeConfirmation,
    continuationTtlSeconds = 90,
    environment,
    reauthAccount,
  } = fixture;
  const pg = getDatabase();
  await setSystemConfigSection(pg.db, "human_verification", { capEnabled: false, ...fixture.humanVerification });
  if (fixture.smsChallenge) await setSystemConfigSection(pg.db, "sms_challenge", fixture.smsChallenge);
  const env = authTestEnv(pg.databaseUrl, {
    IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN: qrMobileOrigin,
    IAM_AUTH_API_WECHAT_QR_AGENT_ID: "1000001",
    IAM_AUTH_API_WECHAT_QR_CALLBACK_URL: qrCallback,
    IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON: JSON.stringify({ fixture: keys.privateKey }),
    ...environment,
  });
  const redis = createOwnedRedisClient(env.redis);
  getRedis().registerClient(redis);
  const messages: string[] = [];
  const options = {
    env,
    logger,
    integrationFetch: {
      wechat: wechatFetch,
      sms: Object.assign(
        async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          messages.push(JSON.parse(String(init?.body)).message);
          return Response.json({ resultCode: "0000", resultInfo: "ok", result: "" });
        },
        { preconnect: fetch.preconnect },
      ),
    },
  };
  const auth = beforeConfirmation
    ? await createAuthWithConfirmationBarrier(options, beforeConfirmation)
    : await createAuthApiApp(options);
  getRedis().registerStopExecutor(auth.close);
  const user = await seedAuthUser(pg.db, redis, {
    username: "test-qr-user",
    name: "QR User",
    status: UserStatus.Enable,
    mobile,
    wxId: bindAccount ? null : "qr-member",
    password,
  });
  const clientCode = "qr-client";
  await seedClient(pg.db, {
    clientCode,
    clientName: "QR Application",
    clientSecret: "fixture",
    status: ClientStatus.Enable,
    ssoEnabled: true,
    ssoConfig:
      protocol === "oidc"
        ? {
            protocol: ClientSsoProtocol.Oidc,
            clientType: OidcClientType.Public,
            redirectUris: [redirectUri],
            postLogoutRedirectUris: [],
            allowedScopes: [OidcScope.OpenId],
          }
        : {
            protocol: ClientSsoProtocol.CustomSso,
            callbackEndpoints: [redirectUri],
            validRedirectUrls: [redirectUri],
            subjectClaims: [SubjectClaim.SubjectIdentifier],
          },
  });
  const kernel = createSessionKernel({
    db: pg.db,
    readSessionTtls: async () => SYSTEM_CONFIG_DEFAULTS.session,
  });
  const clients = createClientSnapshotRuntime({ db: pg.db, redis }).client;
  const protocolOptions = {
    kernel,
    db: pg.db,
    clients,
    codeTtlSeconds: 60,
    continuationTtlSeconds,
    admission: { evaluate: async () => "match" as const },
  };
  const issuer = `${continuationOrigin}/oidc`;
  const state = "client-state";
  let existingSessionToken: string | undefined;
  if (reauthAccount) {
    const username = reauthAccount === "same" ? "test-qr-user" : "other-qr-user";
    if (reauthAccount === "different") await seedAuthUser(pg.db, redis, { username, password });
    const login = await passwordLogin(auth, { username });
    expect(login.status).toBe(200);
    existingSessionToken = sessionToken(login);
    if (fixture.maxAge) {
      await pg.db.update(userSessions).set({ authTime: sql`now() - interval '1 hour'` });
    }
  }
  const resolveRoot = (token: string) => kernel.run((sessions) => sessions.resolveUserSession(token));
  const sessionCookie = existingSessionToken ? `; global_session=${existingSessionToken}` : "";
  if (protocol === "oidc") {
    const oidc = createOidcAuthorization(protocolOptions);
    const parameters = new URLSearchParams({
      client_id: clientCode,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid",
      code_challenge: createHash("sha256").update("qr-fixture").digest("base64url"),
      code_challenge_method: "S256",
      state,
      ...(fixture.maxAge === undefined ? { prompt: "login" } : { max_age: String(fixture.maxAge) }),
    });
    const initial = await oidc.forIssuer(issuer).authorize(parameters, { globalSessionToken: existingSessionToken });
    if (initial.kind !== "login") throw new Error("Expected an OIDC continuation");
    if (existingSessionToken) {
      const guard = await oidc.forIssuer(issuer).checkLoginContinuation(initial.handle, {
        browserBinding: initial.browserBinding,
        globalSessionToken: existingSessionToken,
      });
      expect(guard).toMatchObject({ decision: "login", reauth: true });
    }
    return {
      auth,
      userId: user.id,
      keys,
      protocol,
      messages,
      redis,
      browserCookie: `oidc_interaction_binding=${initial.browserBinding}${sessionCookie}`,
      existingSessionToken,
      resolveRoot,
      query: new URLSearchParams({ protocol, oidcReturn: initial.handle }),
      resume: (token: string) =>
        oidc.forIssuer(issuer).resume(initial.handle, {
          browserBinding: initial.browserBinding,
          globalSessionToken: token,
        }),
    };
  }
  const custom = createCustomSsoAuthorization({
    ...protocolOptions,
    redirectUrls: createSsoRedirectUrlValidator({ logger }),
  });
  async function newCustomBrowser() {
    const initial = await custom.authorize({
      clientCode,
      redirectUrl: redirectUri,
      state,
      globalSessionToken: existingSessionToken,
      ...(fixture.maxAge === undefined ? { prompt: "login" } : { maxAge: String(fixture.maxAge) }),
    });
    if (initial.kind !== "login") throw new Error("Expected a Custom SSO continuation");
    return {
      browserCookie: `custom_sso_continuation=${initial.browserBinding}${sessionCookie}`,
      query: new URLSearchParams({ protocol, ssoReturn: initial.continuation }),
      resume: (token: string) =>
        custom.resume({
          continuation: initial.continuation,
          browserBinding: initial.browserBinding,
          globalSessionToken: token,
        }),
    };
  }
  return {
    auth,
    userId: user.id,
    keys,
    protocol,
    messages,
    ...(await newCustomBrowser()),
    newCustomBrowser,
    existingSessionToken,
    resolveRoot,
    redis,
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

function desktop(f: Fixture, suffix: string, init: RequestInit = {}, peerIp?: string) {
  const headers = new Headers({ Cookie: f.browserCookie });
  if (init.method === "POST") headers.set("Origin", ssoOrigin);
  for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
  return f.auth.app.request(`${ssoOrigin}/auth/wechat-qr${suffix}?${f.query}`, { ...init, headers }, { peerIp });
}

async function confirmOnPhone(f: Fixture, mobileUrl: string, code = "fixture-oauth-code") {
  const mobile = await f.auth.app.request(mobileUrl);
  expect(mobile.status).toBe(302);
  const provider = new URL(required(mobile.headers.get("Location")));
  const state = required(provider.searchParams.get("state"));
  const callback = new URL(required(provider.searchParams.get("redirect_uri")));
  expect(callback.href).toBe(qrCallback);
  callback.search = new URLSearchParams({ state, code }).toString();
  const authorized = await f.auth.app.request(callback, {
    headers: { Cookie: cookie(mobile, `__Host-wecom_oauth_${state}`) },
  });
  expect(authorized.status).toBe(303);
  const confirm = new URL(required(authorized.headers.get("Location")), qrMobileOrigin);
  const flow = confirm.pathname.split("/").at(-1);
  if (!flow) throw new Error("Expected mobile confirmation flow");
  const proof = cookie(authorized, `__Host-wecom_confirm_${flow}`);
  const page = await f.auth.app.request(confirm, { headers: { Cookie: proof } });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("QR Application");
  const confirmed = await f.auth.app.request(`${qrMobileOrigin}/sso/wechat-qr/mobile/decision`, {
    method: "POST",
    headers: { Cookie: proof, "Content-Type": "application/x-www-form-urlencoded", Origin: qrMobileOrigin },
    body: new URLSearchParams({ flow, action: "confirm" }),
  });
  expect(confirmed.status).toBe(200);
  expect(confirmed.headers.getSetCookie().some((entry) => entry.startsWith("global_session="))).toBe(false);
  await confirmed.body?.cancel();
}

async function startQr(f: Fixture) {
  const started = await desktop(f, "", { method: "POST" });
  expect(started.status).toBe(200);
  const { data: qr } = WechatQrStartResponseSchema.parse(await started.json());
  if (qr.decision !== "scan") throw new Error("Expected a QR request");
  return qr;
}

function postDesktopJson(f: Fixture, suffix: string, body: object, peerIp?: string, headers?: HeadersInit) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("Content-Type", "application/json");
  return desktop(f, suffix, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) }, peerIp);
}

function bindPassword(f: Fixture, requestId: string, username = "test-qr-user") {
  const credential = createLoginCredential({
    username,
    password,
    kid: "fixture",
    publicKey: f.keys.publicKey,
    now: Date.now(),
    nonce: randomUUID(),
    wechatQrRequestId: requestId,
  });
  return postDesktopJson(f, `/${requestId}/bind/password`, { credential });
}

async function bindSms(f: Fixture, requestId: string, code?: string, phoneNumber = mobile) {
  return postDesktopJson(f, `/${requestId}/bind/sms${code === undefined ? "/send" : ""}`, { phoneNumber, code });
}

function deliveredWechatCode(message: string | undefined) {
  return required(message?.match(/企业微信扫码绑定，验证码：([0-9]{6})。/u)?.[1] ?? null);
}

test("five invalid WeCom binding codes restrict SMS send and verification for the account", async () => {
  const f = await setup("custom_sso", true, { humanVerification: { imageCaptchaEnabled: false } });
  const qr = await startQr(f);
  await confirmOnPhone(f, qr.mobileUrl);
  const sent = await bindSms(f, qr.requestId);
  expect(await sent.json()).toMatchObject({ data: { decision: "sent" } });
  const code = deliveredWechatCode(f.messages[0]);
  const wrongCode = code === "004567" ? "000000" : "004567";
  const malformed = await bindSms(f, qr.requestId, "4567");
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toMatchObject({ code: CommonErrorCode.BadRequest });

  for (let attempt = 0; attempt < 5; attempt++) {
    const rejected = await bindSms(f, qr.requestId, wrongCode);
    expect(rejected.status).toBe(400);
    expect(rejected.headers.getSetCookie()).toEqual([]);
    expect(await rejected.json()).toMatchObject({
      code: AuthErrorCode.LoginFailed,
      message:
        attempt === 4 ? expect.stringContaining("账号已被临时限制") : "验证码错误，请核对短信；若已使用请重新获取",
    });
    const challenges = await f.redis.keys("sms-challenge:*");
    expect(challenges).toHaveLength(attempt === 4 ? 0 : 1);
  }
  for (const input of [undefined, code]) {
    const restricted = await bindSms(f, qr.requestId, input);
    expect(restricted.status).toBe(400);
    expect(restricted.headers.getSetCookie()).toEqual([]);
    expect(await restricted.json()).toMatchObject({
      code: AuthErrorCode.LoginFailed,
      message: expect.stringContaining("账号已被临时限制"),
    });
  }
  expect(f.messages).toHaveLength(1);
});

test("resending a WeCom binding code preserves the original QR expiry", async () => {
  const f = await setup("custom_sso", true, { continuationTtlSeconds: 1 });
  if (f.protocol !== "custom_sso") throw new Error("Expected a Custom SSO fixture");
  const qr = await startQr(f);
  await confirmOnPhone(f, qr.mobileUrl);
  const sent = await bindSms(f, qr.requestId);
  expect(await sent.json()).toMatchObject({ data: { decision: "sent" } });
  const cooldown = await bindSms(f, qr.requestId);
  expect(cooldown.status).toBe(429);
  expect(Number(cooldown.headers.get("Retry-After"))).toBeGreaterThan(0);
  await expireRedisKey(f.redis, mobileCodeCooldownKey(mobile), 60_000);
  const resent = await bindSms(f, qr.requestId);
  expect(await resent.json()).toMatchObject({ data: { decision: "sent" } });
  expect(f.messages).toHaveLength(2);
  const code = deliveredWechatCode(f.messages[1]);
  const challenges = await f.redis.keys("sms-challenge:*");
  expect(challenges).toHaveLength(1);
  const [codeKey] = challenges;
  if (!codeKey) throw new Error("Expected a WeCom SMS challenge");
  const storedDeadline = await f.redis.pexpiretime(codeKey);
  expect(storedDeadline).toBeGreaterThan(Date.now());
  expect(storedDeadline).toBe(qr.expiresAt);
  const chinaDeadline = new Date(qr.expiresAt + 8 * 60 * 60 * 1000).toISOString();
  expect(f.messages[1]).toContain(
    `北京时间 ${chinaDeadline.slice(5, 10).replace("-", "/")} ${chinaDeadline.slice(11, 19)} 前使用`,
  );

  await Bun.sleep(Math.max(0, qr.expiresAt - Date.now()) + 25);
  const expired = await bindSms(f, qr.requestId, code);
  expect(expired.status).toBe(400);
  expect(expired.headers.getSetCookie()).toEqual([]);
  const expiredSend = await bindSms(f, qr.requestId);
  expect(expiredSend.status).toBe(400);
  expect(await expiredSend.json()).toMatchObject({ code: CommonErrorCode.BadRequest });
  expect(f.messages).toHaveLength(2);
  const remaining = await f.redis.exists(codeKey);
  expect(remaining).toBe(0);
}, 15_000);

test("WeCom SMS binding requires the originating browser, phone confirmation and human verification", async () => {
  const f = await setup("custom_sso", true, { humanVerification: { capEnabled: true } });
  if (f.protocol !== "custom_sso") throw new Error("Expected a Custom SSO fixture");
  const otherBrowser = { ...f, ...(await f.newCustomBrowser()) };
  const qr = await startQr(f);
  const waiting = await bindSms(f, qr.requestId);
  expect(await waiting.json()).toMatchObject({ data: { decision: "restart" } });

  await confirmOnPhone(f, qr.mobileUrl);
  const foreign = await bindSms(otherBrowser, qr.requestId);
  expect(await foreign.json()).toMatchObject({ data: { decision: "restart" } });
  const unverified = await bindSms(f, qr.requestId);
  expect(unverified.status).toBe(400);
  expect(await unverified.json()).toMatchObject({ code: AuthErrorCode.HumanVerificationRequired });
  expect(unverified.headers.get(IMAGE_CAPTCHA_TICKET_HEADER)).toBeTruthy();
  expect(f.messages).toEqual([]);
});

test("WeCom codes are scoped to the QR request, the current account and its phone", async () => {
  const f = await setup("custom_sso", true);
  if (f.protocol !== "custom_sso") throw new Error("Expected a Custom SSO fixture");
  const qr = await startQr(f);
  const otherBrowser = { ...f, ...(await f.newCustomBrowser()) };
  const otherQr = await startQr(otherBrowser);
  await confirmOnPhone(f, qr.mobileUrl);
  await confirmOnPhone(otherBrowser, otherQr.mobileUrl, "member-other");
  const sent = await bindSms(f, qr.requestId);
  expect(await sent.json()).toMatchObject({ data: { decision: "sent" } });
  const code = deliveredWechatCode(f.messages[0]);

  async function expectCodeRejected(response: Response) {
    expect(response.status).toBe(400);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await response.json()).toMatchObject({ code: AuthErrorCode.LoginFailed });
  }

  await expectCodeRejected(await bindSms(otherBrowser, otherQr.requestId, code));

  const { db } = getDatabase();
  const replacementPhone = "17721462866";
  await db.update(users).set({ mobile: replacementPhone }).where(eq(users.id, f.userId));
  await expectCodeRejected(await bindSms(f, qr.requestId, code, replacementPhone));

  const { id } = await seedUser(db, {
    username: "new-phone-owner",
    subjectIdentifier: randomUUID(),
    status: UserStatus.Enable,
    mobile,
  });
  await expectCodeRejected(await bindSms(f, qr.requestId, code));

  await db.update(users).set({ mobile: null }).where(eq(users.id, id));
  await db.update(users).set({ mobile }).where(eq(users.id, f.userId));
  const attempts = await Promise.all([bindSms(f, qr.requestId, code), bindSms(f, qr.requestId, code)]);
  const delivered = attempts.filter((response) => response.headers.has("Set-Cookie"));
  expect(delivered).toHaveLength(1);
  const [success] = delivered;
  if (!success) throw new Error("Expected one successful WeCom binding");
  expect(cookie(success, "global_session")).toStartWith("global_session=");
  expect(await success.json()).toMatchObject({ data: { decision: "continue" } });
  await Promise.all(attempts.filter((response) => response !== success).map((response) => response.body?.cancel()));
  const challenges = await f.redis.keys("sms-challenge:*");
  expect(challenges).toHaveLength(0);
});

test("WeCom SMS binding rechecks the mobile under its user lock after consuming the code", async () => {
  const f = await setup("custom_sso", true);
  if (f.protocol !== "custom_sso") throw new Error("Expected a Custom SSO fixture");
  const qr = await startQr(f);
  await confirmOnPhone(f, qr.mobileUrl);
  expect(await (await bindSms(f, qr.requestId)).json()).toMatchObject({ data: { decision: "sent" } });
  const code = deliveredWechatCode(f.messages[0]);
  const keys = await f.redis.keys("sms-challenge:*");
  expect(keys).toHaveLength(1);
  const [codeKey] = keys;
  if (!codeKey) throw new Error("Expected a WeCom SMS challenge");
  const { db } = getDatabase();
  let verification: Promise<Response> | undefined;
  try {
    await db.transaction(async (tx) => {
      await tx.update(users).set({ mobile: "17721462866" }).where(eq(users.id, f.userId));
      verification = bindSms(f, qr.requestId, code);
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const remaining = await f.redis.exists(codeKey);
        if (remaining === 0) return;
        await Bun.sleep(10);
      }
      throw new Error("Expected the WeCom code to be consumed while the phone change held the user lock");
    });
    if (!verification) throw new Error("Expected a WeCom verification request");
    const result = await verification;
    expect(result.status).toBe(400);
    expect(result.headers.getSetCookie()).toEqual([]);
    expect(await result.json()).toMatchObject({
      code: AuthErrorCode.LoginFailed,
      message: "账号状态已变化，请重新验证",
    });
    const account = await db.query.users.findFirst({ where: { id: f.userId } });
    expect(account?.wxId).toBeNull();
  } finally {
    await Promise.allSettled([verification]);
  }
});

test("WeCom SMS source limits different target phones before gateway delivery or quota reservation", async () => {
  const f = await setup("custom_sso", true, {
    environment: { IAM_AUTH_API_TRUSTED_PROXY_CIDRS: "10.0.0.7/32" },
    smsChallenge: { cooldownSeconds: 37 },
  });
  const qr = await startQr(f);
  await confirmOnPhone(f, qr.mobileUrl);
  const subjects = Array.from({ length: 11 }, (_, index) => ({
    username: `sms-source-user-${index}`,
    name: `SMS source user ${index}`,
    mobile: `1380000${String(index).padStart(4, "0")}`,
    subjectIdentifier: randomUUID(),
    status: UserStatus.Enable,
  }));
  await getDatabase().db.insert(users).values(subjects);
  const send = (phoneNumber: string, peerIp: string, realIp: string) =>
    postDesktopJson(f, `/${qr.requestId}/bind/sms/send`, { phoneNumber }, peerIp, { "X-Real-IP": realIp });

  const [blockedTarget, ...allowed] = subjects;
  if (!blockedTarget) throw new Error("Expected a target outside the source quota");
  for (const [index, target] of allowed.entries()) {
    const sent = await send(target.mobile, "192.0.2.11", `198.51.100.${index + 1}`);
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ data: { decision: "sent", retryAfterSeconds: 37 } });
  }

  const denied = await send(blockedTarget.mobile, "192.0.2.11", "198.51.100.11");
  expect(denied.status).toBe(429);
  expect(await denied.json()).toMatchObject({ code: AuthErrorCode.SmsSendRateLimited });
  expect(Number(denied.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect(f.messages).toHaveLength(10);
  const quotaKey = `sms-challenge-quota:${blockedTarget.mobile}`;
  expect(await f.redis.zcard(quotaKey)).toBe(0);
  expect(await f.redis.exists(`mobile-code-cooldown:${blockedTarget.mobile}`)).toBe(0);

  const sent = await send(blockedTarget.mobile, "10.0.0.7", "198.51.100.11");
  expect(sent.status).toBe(200);
  expect(f.messages).toHaveLength(11);
  expect(await f.redis.zcard(quotaKey)).toBe(1);
});

test.each([
  { dailyLimit: 2, code: AuthErrorCode.SmsHourlyLimit, seconds: 3600 },
  { dailyLimit: 1, code: AuthErrorCode.SmsDailyLimit, seconds: 86400 },
])("WeCom SMS send returns Retry-After for $code", async ({ dailyLimit, code, seconds }) => {
  const f = await setup("custom_sso", true, {
    smsChallenge: { hourlyLimit: 1, dailyLimit },
  });
  if (f.protocol !== "custom_sso") throw new Error("Expected a Custom SSO fixture");
  const qr = await startQr(f);
  await confirmOnPhone(f, qr.mobileUrl);
  expect(await (await bindSms(f, qr.requestId)).json()).toMatchObject({ data: { decision: "sent" } });
  await f.redis.del(`mobile-code-cooldown:${mobile}`);
  const rejected = await bindSms(f, qr.requestId);
  expect(rejected.status).toBe(429);
  expect(await rejected.json()).toMatchObject({ code });
  const wait = Number(rejected.headers.get("Retry-After"));
  expect(wait).toBeGreaterThan(seconds - 5);
  expect(wait).toBeLessThanOrEqual(seconds);
  expect(f.messages).toHaveLength(1);
});

test("desktop-only WeCom issues a QR for the configured mobile origin and leaves local mobile routes unmounted", async () => {
  const mobileOrigin = qrMobileOrigin;
  const f = await setup("custom_sso", false, {
    environment: {
      IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN: mobileOrigin,
      IAM_AUTH_API_WECHAT_QR_AGENT_ID: undefined,
      IAM_AUTH_API_WECHAT_QR_CALLBACK_URL: undefined,
    },
  });
  const capabilities = await f.auth.app.request("/auth/capabilities");
  expect(capabilities.status).toBe(200);
  expect(await capabilities.json()).toMatchObject({ data: { wechatQrEnabled: true } });

  const denied = await desktop(f, "", { method: "POST", headers: { Origin: mobileOrigin } });
  expect(denied.status).toBe(400);
  expect(await denied.json()).toMatchObject({ code: CommonErrorCode.BadRequest, message: "登录请求无效" });
  const qr = await startQr(f);
  expect(qr.mobileUrl).toBe(`${mobileOrigin}/sso/wechat-qr/mobile/${qr.requestId}`);
  const mobile = await f.auth.app.request(`/sso/wechat-qr/mobile/${qr.requestId}`);
  expect(mobile.status).toBe(404);
});

test("mobile-only WeCom serves the callback and leaves desktop routes unmounted", async () => {
  const f = await setup("custom_sso", false, {
    environment: { IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN: undefined },
  });
  const capabilities = await f.auth.app.request("/auth/capabilities");
  expect(capabilities.status).toBe(200);
  expect(await capabilities.json()).toMatchObject({ data: { wechatQrEnabled: false } });

  const start = await desktop(f, "", { method: "POST" });
  expect(start.status).toBe(404);
  const callback = await f.auth.app.request(qrCallback);
  expect(callback.status).toBe(400);
  expect(await callback.text()).toContain("扫码请求已失效");
});

function loginHandle(f: Fixture) {
  return f.protocol === "oidc"
    ? { oidcReturn: required(f.query.get("oidcReturn")) }
    : { ssoReturn: required(f.query.get("ssoReturn")) };
}

function continuationPasswordLogin(
  f: Fixture,
  { cookie = f.browserCookie, ...credentials }: PasswordCredentials & { cookie?: string } = {},
) {
  return passwordLogin(f.auth, credentials, { cookie, ...loginHandle(f) });
}

function expectRejectedWithoutCookie(response: Response) {
  expect(response.status).toBe(400);
  expect(response.headers.getSetCookie()).toEqual([]);
}

for (const protocol of ["custom_sso", "oidc"] as const) {
  const wrongCookie = protocol === "oidc" ? "oidc_interaction_binding=wrong" : "custom_sso_continuation=wrong";
  const loginRequired =
    protocol === "oidc"
      ? { kind: "response", response: { parameters: { error: "login_required" } } }
      : { kind: "login_required" };
  const granted =
    protocol === "oidc"
      ? { kind: "response", response: { parameters: { code: expect.any(String), state: "client-state" } } }
      : { kind: "granted", code: expect.any(String), state: "client-state" };
  test.each(["same", "different"] as const)(
    `${protocol} password binds the %s account and rejects late submissions`,
    async (reauthAccount) => {
      const f = await setup(protocol, false, { reauthAccount });
      if (!f.existingSessionToken) throw new Error("Expected session");
      const nonce = randomUUID();
      for (const cookie of ["", wrongCookie]) {
        expectRejectedWithoutCookie(await continuationPasswordLogin(f, { cookie, nonce }));
      }
      const handle = required(f.query.get(protocol === "oidc" ? "oidcReturn" : "ssoReturn"));
      const binding = required(f.browserCookie.split(";")[0]?.split("=")[1] ?? null);
      const mixed =
        protocol === "oidc"
          ? { ssoReturn: handle, cookie: `custom_sso_continuation=${binding}` }
          : { oidcReturn: handle, cookie: `oidc_interaction_binding=${binding}` };
      expectRejectedWithoutCookie(await passwordLogin(f.auth, { nonce }, mixed));
      expectRejectedWithoutCookie(await continuationPasswordLogin(f, { password: "wrong-password" }));
      expect(await f.resume(f.existingSessionToken)).toMatchObject(loginRequired);
      const result = await continuationPasswordLogin(f, { nonce });
      expect(await result.json()).toMatchObject({ data: { nextStep: "continue" } });
      const token = sessionToken(result);
      expect(token === f.existingSessionToken).toBe(reauthAccount === "same");
      expectRejectedWithoutCookie(await continuationPasswordLogin(f));
      expect(await f.resume(token)).toMatchObject(granted);
      expect((await continuationPasswordLogin(f)).status).toBe(400);
    },
  );

  test(`concurrent ${protocol} password submissions deliver only the winning root`, async () => {
    const f = await setup(protocol, false);
    const { db } = getDatabase();
    await seedAuthUser(db, f.redis, { username: "second-user", password });
    const attempts = await Promise.all([
      continuationPasswordLogin(f),
      continuationPasswordLogin(f, { username: "second-user" }),
    ]);
    expect(attempts.map((attempt) => attempt.status).sort()).toEqual([200, 400]);
    const winner = attempts.find((attempt) => attempt.status === 200);
    if (!winner) throw new Error("Expected one successful login");
    expect(attempts.find((attempt) => attempt.status === 400)?.headers.getSetCookie()).toEqual([]);
    const token = sessionToken(winner);
    const root = await f.resolveRoot(token);
    if (root.status !== "resolved") throw new Error("Expected an active session");
    const active = await db.select({ id: userSessions.id }).from(userSessions).where(isNull(userSessions.revokedAt));
    expect(active).toEqual([{ id: root.value.userSession.userSessionId }]);
    const resumed = await Promise.allSettled([f.resume(token), f.resume(token)]);
    const successes = resumed.filter((result) => result.status === "fulfilled");
    expect(successes).toHaveLength(1);
    expect(successes[0]?.value).toMatchObject(granted);
    const rejected = resumed.find((result) => result.status === "rejected");
    expect(rejected?.reason).toBeInstanceOf(protocol === "oidc" ? OidcProtocolError : BadRequestError);
  });

  test(`${protocol} SMS binds only after a verified challenge and ignores client session IDs`, async () => {
    const f = await setup(protocol, false, { reauthAccount: "same" });
    if (!f.existingSessionToken) throw new Error("Expected session");
    const post = (path: string, body: object, cookie = f.browserCookie) =>
      f.auth.app.request(
        ssoOrigin + path,
        {
          method: "POST",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        { peerIp: "192.0.2.14" },
      );
    const sent = await post("/auth/sms/send", { phoneNumber: mobile, usage: "login" });
    expect(sent.status).toBe(200);
    const code = required(f.messages[0]?.match(/短信登录，验证码：([0-9]{6})。/u)?.[1] ?? null);
    const submit = (code: string, cookie = f.browserCookie) =>
      post(
        "/auth/login/mobile",
        {
          phoneNumber: mobile,
          code,
          ...loginHandle(f),
          userSessionId: randomUUID(),
        },
        cookie,
      );
    expectRejectedWithoutCookie(await submit(code, wrongCookie));
    expect((await submit(code === "000000" ? "111111" : "000000")).status).not.toBe(200);
    expect(await f.resume(f.existingSessionToken)).toMatchObject(loginRequired);
    const result = await submit(code);
    expect(await result.json()).toMatchObject({ data: { nextStep: "continue" } });
    expect(cookie(result, "global_session")).toBe(`global_session=${f.existingSessionToken}`);
    expect(await f.resume(f.existingSessionToken)).toMatchObject(granted);
  });

  test.each([
    { method: "password", maxAge: undefined },
    { method: "password", maxAge: 60 },
    { method: "wechat", maxAge: 60 },
  ])(
    `failed continuation storage cannot satisfy ${protocol} reauthentication via $method (max_age=$maxAge)`,
    async ({ method, maxAge }) => {
      const f = await setup(protocol, false, { reauthAccount: "same", maxAge });
      if (!f.existingSessionToken) throw new Error("Expected session");
      const { db } = getDatabase();
      const before = await f.resolveRoot(f.existingSessionToken);
      if (before.status !== "resolved") throw new Error("Missing original session");
      await db.execute(sql`CREATE FUNCTION reject_login_binding() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'unavailable'; END $$`);
      try {
        await db.execute(sql`CREATE TRIGGER reject_login_binding BEFORE UPDATE OF payload ON ${protocolTransientStates}
      FOR EACH ROW EXECUTE FUNCTION reject_login_binding()`);
        let failed: Response;
        if (method === "wechat") {
          const qr = await startQr(f);
          await confirmOnPhone(f, qr.mobileUrl);
          failed = await desktop(f, `/${qr.requestId}/complete`, { method: "POST" });
        } else {
          failed = await continuationPasswordLogin(f);
        }
        expect(failed.status).toBe(503);
        expect(failed.headers.getSetCookie()).toEqual([]);
        expect(failed.headers.has("Retry-After")).toBe(true);
        const after = await f.resolveRoot(f.existingSessionToken);
        if (after.status !== "resolved") throw new Error("Lost original session");
        expect(after.value.userSession.authTime).toBe(before.value.userSession.authTime);
        expect(await f.resume(f.existingSessionToken)).toMatchObject(loginRequired);
      } finally {
        await db.execute(sql`DROP FUNCTION reject_login_binding() CASCADE`);
      }
      const retry = await continuationPasswordLogin(f);
      expect(retry.status).toBe(200);
      expect(await f.resume(sessionToken(retry))).toMatchObject(granted);
    },
  );

  test(`${protocol} accepts reauthentication on the same bound root after max_age passes`, async () => {
    const f = await setup(protocol, false, { maxAge: 60 });
    const first = await continuationPasswordLogin(f);
    const token = sessionToken(first);
    const cookie = `${f.browserCookie}; global_session=${token}`;
    expectRejectedWithoutCookie(await continuationPasswordLogin(f, { cookie }));
    await getDatabase().db.update(userSessions).set({ authTime: sql`now() - interval '2 minutes'` });
    expect(await f.resume(token)).toMatchObject(loginRequired);
    const refreshed = await continuationPasswordLogin(f, { cookie });
    expect(refreshed.status).toBe(200);
    expect(sessionToken(refreshed) === token).toBe(true);
    expect(await f.resume(token)).toMatchObject(granted);
  });

  test(`${protocol} QR inspection leaves a reusable request unbound until active login`, async () => {
    const f = await setup(protocol, false, { maxAge: 60 });
    const first = sessionToken(await passwordLogin(f.auth));
    const reused = await desktop(f, "", {
      method: "POST",
      headers: { Cookie: `${f.browserCookie}; global_session=${first}` },
    });
    expect(await reused.json()).toMatchObject({ data: { decision: "continue" } });
    expect(reused.headers.getSetCookie()).toEqual([]);
    const second = sessionToken(await passwordLogin(f.auth));
    expect(second).not.toBe(first);
    expect(await f.resume(second)).toMatchObject(granted);
  });

  test(`expired ${protocol} handles cannot refresh a root or be used for QR login`, async () => {
    const f = await setup(protocol, false, { reauthAccount: "same" });
    if (!f.existingSessionToken) throw new Error("Expected session");
    const { db } = getDatabase();
    const before = await f.resolveRoot(f.existingSessionToken);
    if (before.status !== "resolved") throw new Error("Missing original root");
    await db
      .update(protocolTransientStates)
      .set({ createdAt: sql`now() - interval '2 minutes'`, expiresAt: sql`now() - interval '1 minute'` });
    expectRejectedWithoutCookie(await continuationPasswordLogin(f));
    expectRejectedWithoutCookie(await desktop(f, "", { method: "POST" }));
    const result = await f.resume(f.existingSessionToken).catch((error: unknown) => error);
    expect(result).toBeInstanceOf(protocol === "oidc" ? OidcProtocolError : BadRequestError);
    const after = await f.resolveRoot(f.existingSessionToken);
    if (after.status !== "resolved") throw new Error("Lost original root");
    expect(after.value.userSession.authTime).toBe(before.value.userSession.authTime);
  });

  test(`a revoked root forces a restart for a bound ${protocol} request`, async () => {
    const f = await setup(protocol, false);
    const token = sessionToken(await continuationPasswordLogin(f));
    const { db } = getDatabase();
    await db.update(userSessions).set({ revokedAt: sql`now()` });
    expectRejectedWithoutCookie(
      await continuationPasswordLogin(f, { cookie: `${f.browserCookie}; global_session=${token}` }),
    );
    const result = await f.resume(token).catch((error: unknown) => error);
    if (protocol === "oidc") expect(result).toMatchObject({ errorCode: "login_required" });
    else expect(result).toBeInstanceOf(BadRequestError);
  });

  test(`a bound ${protocol} request cannot start a new QR login after another tab changes the root`, async () => {
    const f = await setup(protocol, false, { environment: { IAM_AUTH_API_DB_POOL_MAX: "1" } });
    const login = await continuationPasswordLogin(f);
    expect(login.status).toBe(200);
    const other = await passwordLogin(f.auth);
    const start = await desktop(f, "", {
      method: "POST",
      headers: { Cookie: `${f.browserCookie}; ${cookie(other, "global_session")}` },
    });
    expectRejectedWithoutCookie(start);
    const wrongToken = sessionToken(other);
    if (protocol === "custom_sso") {
      expect(await f.resume(wrongToken).catch((error: unknown) => error)).toBeInstanceOf(BadRequestError);
    } else {
      expect(await f.resume(wrongToken)).toMatchObject(loginRequired);
    }
    expect(await f.resume(sessionToken(login))).toMatchObject(granted);
  });

  test.each(["same", "different"] as const)(
    `${protocol} reauthenticates the %s account via WeCom QR`,
    async (reauthAccount) => {
      const f = await setup(protocol, false, { reauthAccount });
      if (!f.existingSessionToken) throw new Error("Expected a previous session");
      const before = await f.resolveRoot(f.existingSessionToken);
      if (before.status !== "resolved") throw new Error("Expected the previous session to be active");
      const qr = await startQr(f);
      const pending = await desktop(f, `/${qr.requestId}/complete`, { method: "POST" });
      expect(await pending.json()).toMatchObject({ data: { decision: "pending" } });
      await confirmOnPhone(f, qr.mobileUrl);
      const completed = await desktop(f, `/${qr.requestId}/complete`, { method: "POST" });
      expect(await completed.json()).toMatchObject({ data: { decision: "continue" } });
      const root = sessionToken(completed);
      const after = await f.resolveRoot(root);
      if (after.status !== "resolved") throw new Error("Expected the QR session to be active");
      expect(after.value.userSession.amr).toEqual(["wechat"]);
      if (reauthAccount === "same") {
        expect(root).toBe(f.existingSessionToken);
        expect(after.value.userSession.authTime).toBeGreaterThan(before.value.userSession.authTime);
      } else {
        expect(root).not.toBe(f.existingSessionToken);
        expect(await f.resolveRoot(f.existingSessionToken)).toEqual({ status: "terminated" });
      }
      expect(await f.resume(root)).toMatchObject(granted);
    },
  );
}

test("OIDC password cannot complete a request from a different issuer", async () => {
  const f = await setup("oidc", false, { continuationOrigin: qrMobileOrigin });
  expectRejectedWithoutCookie(await continuationPasswordLogin(f));
});

for (const protocol of ["custom_sso", "oidc"] as const) {
  for (const method of ["linked", "password", "sms"] as const) {
    test(`${protocol} resumes the original browser after WeCom confirmation (${method})`, async () => {
      const bindAccount = method !== "linked";
      const f = await setup(protocol, bindAccount);
      const missingBinding = await desktop(f, "", { method: "POST", headers: { Cookie: "" } });
      expect(missingBinding.status).toBe(400);
      const qr = await startQr(f);
      const events = await desktop(f, `/${qr.requestId}/events`);
      expect(events.headers.get("Content-Type")).toStartWith("text/event-stream");
      if (!events.body) throw new Error("Expected a WeCom event stream");
      const reader = events.body.getReader();
      try {
        const firstEvent = await reader.read();
        expect(new TextDecoder().decode(firstEvent.value)).toContain('"status":"waiting"');
      } finally {
        await reader.cancel();
      }
      await confirmOnPhone(f, qr.mobileUrl);
      const status = await desktop(f, `/${qr.requestId}/status`);
      expect(await status.json()).toMatchObject({ data: { status: bindAccount ? "binding_required" : "confirmed" } });

      const completePath = `/${qr.requestId}/complete`;
      let completed: Response;
      if (method === "password") {
        completed = await bindPassword(f, qr.requestId);
      } else if (method === "sms") {
        const send = await bindSms(f, qr.requestId, undefined, ` ${mobile} `);
        expect(await send.json()).toMatchObject({ data: { decision: "sent" } });
        const code = deliveredWechatCode(f.messages[0]);
        completed = await bindSms(f, qr.requestId, code, `\t${mobile} `);
      } else {
        const attempts = await Promise.all([
          desktop(f, completePath, { method: "POST" }),
          desktop(f, completePath, { method: "POST" }),
        ]);
        const delivered = attempts.filter((attempt) => attempt.headers.has("Set-Cookie"));
        expect(delivered).toHaveLength(1);
        const [winner] = delivered;
        const duplicate = attempts.find((attempt) => attempt !== winner);
        if (!winner || !duplicate) throw new Error("Expected one completion and one duplicate");
        completed = winner;
        expect(await duplicate.json()).toMatchObject({ data: { decision: "restart" } });
      }
      expect(completed.status).toBe(200);
      expect(await completed.json()).toMatchObject({ data: { decision: "continue" } });
      const root = sessionToken(completed);
      const replayed = await desktop(f, completePath, { method: "POST" });
      expect(await replayed.json()).toMatchObject({ data: { decision: "restart" } });
      expect(replayed.headers.getSetCookie()).toEqual([]);
      if (method === "linked") {
        const retried = await desktop(f, completePath, {
          method: "POST",
          headers: { Cookie: `${f.browserCookie}; global_session=${root}` },
        });
        expect(await retried.json()).toMatchObject({ data: { decision: "continue" } });
        expect(retried.headers.getSetCookie()).toEqual([]);
        const passwordResponse = await passwordLogin(f.auth);
        expect(passwordResponse.status).toBe(200);
        const otherRoot = sessionToken(passwordResponse);
        expect(otherRoot).not.toBe(root);
        const wrongRoot = await f.resume(otherRoot).catch((error: unknown) => error);
        if (protocol === "oidc")
          expect(wrongRoot).toMatchObject({ kind: "response", response: { parameters: { error: "login_required" } } });
        else expect(wrongRoot).toBeInstanceOf(BadRequestError);
      }
      const result = await f.resume(root);
      expect(result).toMatchObject(
        protocol === "oidc"
          ? {
              kind: "response",
              response: { redirectUri, parameters: { state: "client-state", code: expect.any(String) } },
            }
          : { kind: "granted", redirectUrl: redirectUri, state: "client-state", code: expect.any(String) },
      );
      const failure = await f.resume(root).catch((error: unknown) => error);
      if (protocol === "oidc") {
        expect(failure).toBeInstanceOf(OidcProtocolError);
        expect(failure).toMatchObject({ errorCode: "invalid_request" });
      } else expect(failure).toBeInstanceOf(BadRequestError);
      if (bindAccount) {
        const bound = await getDatabase().db.query.users.findFirst({ where: { id: f.userId } });
        expect(bound?.wxId).toBe("qr-member");
      }
    });
  }
}

test("only one account can bind the same external WeCom identity across concurrent QR requests", async () => {
  const first = await setup("custom_sso", true);
  if (first.protocol !== "custom_sso") throw new Error("Expected a Custom SSO fixture");
  const second = { ...first, ...(await first.newCustomBrowser()) };
  const { db } = getDatabase();
  const account = await seedAuthUser(db, first.redis, { username: "second-qr-user", password });
  const [firstQr, secondQr] = await Promise.all([startQr(first), startQr(second)]);
  const openId = "external-same-identity";
  await Promise.all([
    confirmOnPhone(first, firstQr.mobileUrl, openId),
    confirmOnPhone(second, secondQr.mobileUrl, openId),
  ]);
  const responses = await Promise.all([
    bindPassword(first, firstQr.requestId),
    bindPassword(second, secondQr.requestId, "second-qr-user"),
  ]);
  expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
  const winner = responses.findIndex((response) => response.ok);
  const success = responses[winner];
  const denied = responses.find((response) => !response.ok);
  if (!success || !denied) throw new Error("Expected one accepted and one rejected binding");
  expect(await success.json()).toMatchObject({ data: { decision: "continue" } });
  expect(cookie(success, "global_session")).toStartWith("global_session=");
  expect(await denied.json()).toMatchObject({
    code: AuthErrorCode.LoginFailed,
    message: "企业微信绑定冲突，请联系管理员",
  });
  expect(denied.headers.getSetCookie()).toEqual([]);
  const bindings = await db.select().from(userWechatExternalBindings);
  expect(bindings).toMatchObject([{ openId, userId: winner === 0 ? first.userId : account.id, revokedAt: null }]);
});

test("replacing a QR after commit preserves the binding and pending publication", async () => {
  const committed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await setup("custom_sso", true, {
    async beforeConfirmation() {
      committed.resolve();
      await release.promise;
    },
  });
  const original = await startQr(f);
  await confirmOnPhone(f, original.mobileUrl);
  const binding = bindPassword(f, original.requestId);
  try {
    const milestone = await Promise.race([committed.promise, binding]);
    expect(milestone).toBeUndefined();
    const { db } = getDatabase();
    const next = await startQr(f);
    expect(next.requestId).not.toBe(original.requestId);
    release.resolve();
    const result = await binding;
    expect(await result.json()).toMatchObject({ data: { decision: "restart" } });
    expect(result.headers.getSetCookie()).toEqual([]);

    const bound = await db.query.users.findFirst({ where: { id: f.userId } });
    const audit = await db.select().from(auditLogs).where(eq(auditLogs.action, "self.wecom.bind"));
    const entries = await db.select().from(userDocuments).where(isNotNull(userDocuments.dirtyAt));
    expect(bound?.wxId).toBe("qr-member");
    expect(audit).toMatchObject([{ outcome: "success", targetId: f.userId }]);
    expect(entries).toMatchObject([{ userId: f.userId, requestedVersion: "2", sourceVersion: "1" }]);

    await confirmOnPhone(f, next.mobileUrl);
    const status = await desktop(f, `/${next.requestId}/status`);
    expect(await status.json()).toMatchObject({ data: { status: "confirmed" } });
    const completed = await desktop(f, `/${next.requestId}/complete`, { method: "POST" });
    expect(await completed.json()).toMatchObject({ data: { decision: "continue" } });
    expect(cookie(completed, "global_session")).toStartWith("global_session=");
  } finally {
    release.resolve();
    await Promise.allSettled([binding]);
  }
});

test("OIDC desktop start rejects a continuation from a different issuer with its original Cookie", async () => {
  const f = await setup("oidc", false, { continuationOrigin: qrMobileOrigin });
  expectRejectedWithoutCookie(await desktop(f, "", { method: "POST" }));
});

test("development OpenAPI includes canonical authentication and both WeCom route families", async () => {
  const f = await setup("oidc", false);
  const auth = await f.auth.app.request("/auth/doc");
  expect(auth.status).toBe(200);
  const authDocument = await auth.json();
  expect(authDocument.openapi).toBe("3.1.0");
  expect(
    authDocument.paths["/auth/capabilities"].get.responses["200"].content["application/json"].schema.properties.data,
  ).toEqual({ $ref: "#/components/schemas/AuthCapabilities" });
  expect(authDocument.paths["/auth/wechat-qr"].post.parameters).toContainEqual(
    expect.objectContaining({
      in: "query",
      required: true,
      style: "form",
      explode: true,
      schema: { $ref: "#/components/schemas/WechatQrContinuation" },
    }),
  );
  expect(authDocument.components.schemas.WechatQrContinuation.oneOf).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        required: expect.arrayContaining(["protocol", "oidcReturn"]),
        properties: expect.objectContaining({ ssoReturn: expect.objectContaining({ not: {} }) }),
      }),
      expect.objectContaining({
        required: ["protocol", "ssoReturn"],
        properties: expect.objectContaining({ oidcReturn: expect.objectContaining({ not: {} }) }),
      }),
    ]),
  );
  expect(authDocument.paths["/auth/sms/verify"]).toBeUndefined();
  expect(authDocument.paths["/auth/sms/send"].post).toMatchObject({
    requestBody: {
      content: {
        "application/json": { schema: { properties: { usage: { enum: ["login", "password_reset"] } } } },
      },
    },
    responses: {
      429: { headers: { "Retry-After": { schema: { type: "integer" } } } },
      200: {
        content: {
          "application/json": { schema: { properties: { data: { required: ["retryAfterSeconds"] } } } },
        },
      },
      503: { content: { "application/json": expect.any(Object) } },
    },
  });
  const reset = authDocument.paths["/auth/recovery/password-reset"].post;
  expect(reset.parameters).toContainEqual(
    expect.objectContaining({
      in: "header",
      name: IMAGE_CAPTCHA_PROOF_HEADER,
      required: false,
    }),
  );
  expect(reset.responses).toMatchObject({
    400: { headers: { [IMAGE_CAPTCHA_TICKET_HEADER]: { schema: { type: "string" } } } },
    503: { content: { "application/json": expect.any(Object) } },
  });
  const security = [{ IamRootSessionCookie: [] }, { IamRootSessionAuthorization: [] }];
  expect(authDocument.paths["/auth/account/mobile"].post).toMatchObject({
    security,
    requestBody: {
      content: {
        "application/json": {
          schema: {
            properties: { code: { type: "string", pattern: "^[0-9]{6}$" } },
          },
        },
      },
    },
  });
  expect(authDocument.paths["/auth/account/mobile/send-code"].post).toMatchObject({
    security,
    responses: { "429": { headers: { "Retry-After": { schema: { type: "integer" } } } } },
  });
  expect(authDocument.components.securitySchemes.IamRootSessionCookie).toMatchObject({
    in: "cookie",
    name: "global_session",
  });
  const bindingSend = authDocument.paths["/auth/account/mobile/send-code"].post.responses;
  const wecomSend = authDocument.paths["/auth/wechat-qr/{requestId}/bind/sms/send"].post.responses;
  for (const status of [429, 500, 503]) expect(wecomSend[status]).toEqual(bindingSend[status]);
  expect(wecomSend[500].content["application/json"].schema.anyOf).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        properties: {
          data: expect.objectContaining({
            properties: { requestId: expect.objectContaining({ type: "string" }) },
          }),
          code: expect.any(Object),
          message: expect.any(Object),
        },
      }),
    ]),
  );
  for (const [path, steps] of [
    ["/auth/login/password", ["continue", "suggest_mobile_binding"]],
    ["/auth/login/mobile", ["continue"]],
  ] as const) {
    const success = authDocument.paths[path].post.responses[200].content["application/json"].schema;
    expect(success.properties.data.required).toEqual(["nextStep"]);
    expect(success.properties.data.properties).toEqual({ nextStep: { type: "string", enum: steps } });
  }
  expect(authDocument.paths).toMatchObject({
    "/auth/captcha/cap/{siteKey}/challenge": { post: expect.any(Object) },
    "/auth/captcha/cap/{siteKey}/redeem": { post: expect.any(Object) },
    "/auth/captcha/image/challenge": { post: expect.any(Object) },
    "/auth/captcha/image/answer": { post: expect.any(Object) },
    "/auth/client/status": { get: expect.any(Object) },
    "/auth/recovery/users/{username}/masked-mobile": { get: expect.any(Object) },
    "/auth/recovery/password-reset": { post: expect.any(Object) },
    "/auth/account/password": { post: expect.any(Object) },
    "/auth/account/mobile": { post: expect.any(Object) },
    "/auth/wechat-qr": { post: expect.any(Object) },
    "/auth/wechat-qr/{requestId}/status": { get: expect.any(Object) },
    "/auth/wechat-qr/{requestId}/events": { get: expect.any(Object) },
    "/auth/wechat-qr/{requestId}/complete": { post: expect.any(Object) },
    "/auth/wechat-qr/{requestId}/bind/password": { post: expect.any(Object) },
    "/auth/wechat-qr/{requestId}/bind/sms": {
      post: {
        requestBody: {
          content: {
            "application/json": { schema: { properties: { code: { type: "string", pattern: "^[0-9]{6}$" } } } },
          },
        },
      },
    },
    "/auth/wechat-qr/{requestId}/bind/sms/send": {
      post: { responses: { 429: { headers: { "Retry-After": { schema: { type: "integer" } } } } } },
    },
  });
  const sso = await f.auth.app.request("/sso/doc");
  expect(sso.status).toBe(200);
  expect((await sso.json()).paths).toMatchObject({
    "/sso/thirdparty/{clientCode}": { get: expect.any(Object) },
    "/sso/third-party/wx": { get: expect.any(Object) },
    "/sso/wechat-qr/mobile/{requestId}": { get: expect.any(Object) },
    "/sso/wechat-qr/mobile/callback": { get: expect.any(Object) },
    "/sso/wechat-qr/mobile/confirm/{flowId}": { get: expect.any(Object) },
    "/sso/wechat-qr/mobile/decision": { post: expect.any(Object) },
  });
});
