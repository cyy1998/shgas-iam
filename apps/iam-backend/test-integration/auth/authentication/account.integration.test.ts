import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createSystemConfigCacheInvalidation } from "@backend/directory/system-config/runtime";
import { createSubjectFactsReader, createSubjectFactsRedisCache } from "@backend/documents/core/user";
import { createHumanVerification } from "@backend/identity/authentication/human-verification";
import { createUserSessionAuthenticationAdapter } from "@backend/identity/authentication/login";
import { createSmsChallengeService, mobileCodeCooldownKey } from "@backend/identity/authentication/sms-challenge";
import { createClientSecretAuthenticator, createClientSnapshotRuntime } from "@backend/identity/client-snapshot";
import { createRedisLoginRestrictionStore } from "@backend/identity/login-restriction/redis-login-restriction-store";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessOperations,
  createSubjectAccessStore,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { auditLogs, userDocumentOutboxEntries, users } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient, seedUser } from "@backend/platform/db/testing/seed";
import createApp from "@backend/platform/http/core/create-app";
import { customSsoLocalSessionCookieName } from "@backend/platform/http/http";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import {
  createCustomSsoAuthorization,
  createCustomSsoOperations,
  createSsoRedirectUrlValidator,
} from "@backend/protocols/custom-sso/sso";
import appConfig from "@backend/surfaces/auth/app.config";
import { createAuthApiApp, createAuthApiComposition } from "@backend/surfaces/auth/bootstrap";
import { AuthErrorCode, IMAGE_CAPTCHA_PROOF_HEADER, IMAGE_CAPTCHA_TICKET_HEADER } from "@iam/contracts-auth";
import { createLoginCredential } from "@iam/contracts-auth/login-credential";
import { ClientSsoProtocol, SubjectClaim, UserStatus } from "@iam/contracts-core";
import { createPermittedClientSubjectProjectionService } from "@iam/contracts-core/subject-projection";
import { DirectoryErrorCode, SYSTEM_CONFIG_DEFAULTS, type SystemConfigValueMap } from "@iam/contracts-directory";
import { waitForCondition } from "@iam/test-support/external-test-resources";
import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { sm2, sm3 } from "sm-crypto";
import { setSystemConfigSection } from "../../directory/system-config/fixtures";
import { authTestEnv, expireRedisKey, seedAuthUser, ssoOrigin, useAuthRedis } from "../support/auth-testkit";

const getDatabase = useDrizzlePostgresTestHarness();
const username = "auth-fixture-user";
const password = "Fixture1-old";
const newPassword = "Fixture2-new";
const mobile = "17721462865";
const redirect = "https://app.example.test/callback";
const logger = pino({ enabled: false });
const internalSecret = "internal-fixture";
const getRedis = useAuthRedis();
const keys = sm2.generateKeyPairHex();

async function authWithSessionFault(
  options: Parameters<typeof createAuthApiApp>[0],
  fault: { action: "revoke" | "create" | "capture"; after: boolean; armed: boolean; confirmedFailure?: boolean },
) {
  const composition = await createAuthApiComposition(options);
  const { redis } = composition.runtime;
  const evalRedis = redis.eval;
  const prefix = `${composition.env.sessionKernel.namespace}:unified:v1:`;
  spyOn(redis, "eval").mockImplementation(async (script, keyCount, ...args) => {
    const run = (): Promise<unknown> => Reflect.apply(evalRedis, redis, [script, keyCount, ...args]);
    if (fault.armed && keyCount === 0 && args[0] === prefix && JSON.parse(String(args[1])).action === fault.action) {
      fault.armed = false;
      if (fault.confirmedFailure) return JSON.stringify({ status: "failed", observedAt: Date.now() });
      if (fault.after) await run();
      throw new Error("Injected Redis transport failure");
    }
    return await run();
  });
  return {
    app: createApp(appConfig, {
      env: composition.env,
      logger: composition.logger,
      routes: composition.routes,
      middlewares: {},
    }),
    close: composition.close,
  };
}

async function fixture(
  overrides: NodeJS.ProcessEnv = {},
  fault?: Parameters<typeof authWithSessionFault>[1],
  fixtureLogger = logger,
  config?: {
    humanVerification?: Partial<SystemConfigValueMap["human_verification"]>;
    smsChallenge?: Partial<SystemConfigValueMap["sms_challenge"]>;
    smsProviderResultCode?: string;
  },
) {
  const pg = getDatabase();
  await setSystemConfigSection(pg.db, "human_verification", { capEnabled: false, ...config?.humanVerification });
  if (config?.smsChallenge) await setSystemConfigSection(pg.db, "sms_challenge", config.smsChallenge);
  const env = authTestEnv(pg.databaseUrl, {
    IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON: JSON.stringify({ fixture: keys.privateKey }),
    ...overrides,
  });
  const sms: { mobile: string; message: string }[] = [];
  const options: NonNullable<Parameters<typeof createAuthApiApp>[0]> = {
    env,
    logger: fixtureLogger,
    integrationFetch: {
      sms: Object.assign(
        async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          sms.push(JSON.parse(String(init?.body)));
          return Response.json({ resultCode: config?.smsProviderResultCode ?? "0000", resultInfo: "ok", result: "" });
        },
        { preconnect: fetch.preconnect },
      ),
      wechat: Object.assign(
        async (input: Parameters<typeof fetch>[0]) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith("/gettoken"))
            return Response.json({ errcode: 0, access_token: "fixture-token", expires_in: 7200 });
          if (url.pathname.endsWith("/getuserinfo")) return Response.json({ errcode: 0, userid: "fixture-member" });
          throw new Error("Unexpected WeCom endpoint");
        },
        { preconnect: fetch.preconnect },
      ),
    },
  };
  const auth = fault ? await authWithSessionFault(options, fault) : await createAuthApiApp(options);
  getRedis().registerStopExecutor(auth.close);
  const redis = createOwnedRedisClient(env.redis);
  getRedis().registerClient(redis);
  const seedSsoClient = (clientCode: string) =>
    seedClient(pg.db, {
      clientCode,
      clientSecret: internalSecret,
      ssoEnabled: true,
      ssoSecret: internalSecret,
      ssoCredentialId: randomUUID(),
      ssoSecretUpdatedAt: new Date().toISOString(),
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackEndpoints: ["https://app.example/account"],
        validRedirectUrls: [redirect],
        subjectClaims: [SubjectClaim.SubjectIdentifier],
      },
    });
  const [{ id: userId, subjectIdentifier }] = await Promise.all([
    seedAuthUser(pg.db, redis, { username, name: "Fixture User", password, mobile, wxId: "fixture-member" }),
    seedSsoClient("iam"),
  ]);
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis,
    ...env.sessionKernel,
    readSessionTtls: async () => SYSTEM_CONFIG_DEFAULTS.session,
    assertOperationActive: requireSubjectAccessOperation,
  });
  const store = createSubjectAccessStore({ db: pg.db, redis });
  const operations: ReturnType<typeof createSubjectAccessOperations> = createSubjectAccessOperations({
    store,
  });
  const sessions = createUserSessionAuthenticationAdapter(kernel, operations);
  const issueRoot = async (subject = subjectIdentifier) =>
    (await sessions.createPrincipalSession(subject, { amr: ["pwd"] })).token;
  const resolveRoot = (token: string) =>
    operations.run((operation) => kernel.forOperation(operation).resolveUserSession(token));
  const listRoots = () =>
    operations.run((operation) =>
      kernel.forOperation(operation).listSessions({ kind: "userSession", offset: 0, limit: 10 }),
    );

  function post(path: string, body: object, headers: Record<string, string> = {}, peerIp?: string) {
    return auth.app.request(
      `${ssoOrigin}${path}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      },
      { peerIp },
    );
  }

  const sendLoginCode = (phoneNumber = mobile) => post("/auth/sms/send", { usage: "login", phoneNumber });
  const resetPassword = (code: string) => post("/auth/recovery/password-reset", { username, code, newPassword });
  const sendBindingCode = (phoneNumber: string, headers: Record<string, string>) =>
    post("/auth/account/mobile/send-code", { phoneNumber }, headers);
  const accountHeaders = (root: string) => ({ Client: "iam", Cookie: `global_session=${root}` });

  function passwordLogin(input = password, headers?: Record<string, string>) {
    const credential = createLoginCredential({
      username,
      password: input,
      kid: "fixture",
      publicKey: keys.publicKey,
      now: Date.now(),
      nonce: randomUUID(),
    });
    return post("/auth/login/password", { credential }, headers);
  }

  async function createOtherAccount(values: { mobile?: string; status?: UserStatus } = {}) {
    const user = await seedAuthUser(pg.db, redis, { username: "second-auth-fixture-user", ...values });
    return { id: user.id, issueRoot: () => issueRoot(user.subjectIdentifier) };
  }

  async function issueLocalSession(root: string) {
    await seedSsoClient("app");
    const snapshots = createClientSnapshotRuntime({ db: pg.db, redis });
    const shared = { redis, namespace: env.sessionKernel.namespace, kernel, clients: snapshots.client };
    const authorization = createCustomSsoAuthorization({
      ...shared,
      codeTtlSeconds: 60,
      continuationTtlSeconds: 60,
      redirectUrls: createSsoRedirectUrlValidator({ logger }),
      admission: { evaluate: async () => "match" as const },
    });
    const projection = createPermittedClientSubjectProjectionService<SubjectAccessOperation>({
      subjectFacts: createSubjectFactsReader({ db: pg.db, cache: createSubjectFactsRedisCache(redis) }),
      assertPermission: (operation, subject) => operation.requirePermission(subject),
    });
    const custom = createCustomSsoOperations({
      ...shared,
      projection,
      tokenTtlSeconds: 60,
      credentials: createClientSecretAuthenticator(snapshots.credential),
    });
    const granted = await operations.run((operation) =>
      authorization.forOperation(operation).authorize({
        clientCode: "app",
        redirectUrl: redirect,
        globalSessionToken: root,
      }),
    );
    if (granted.kind !== "granted") throw new Error("Expected Custom SSO authorization");
    return await operations.run((operation) =>
      custom.forOperation(operation).exchange({
        clientCode: "app",
        code: granted.code,
        clientSecret: internalSecret,
        clientIp: "127.0.0.1",
        redirectUri: redirect,
      }),
    );
  }

  return {
    auth,
    env,
    pg,
    redis,
    userId,
    subjectIdentifier,
    post,
    accountHeaders,
    passwordLogin,
    sendLoginCode,
    resetPassword,
    sendBindingCode,
    createOtherAccount,
    sms,
    issueRoot,
    resolveRoot,
    listRoots,
    issueLocalSession,
  };
}

function oaPath(loginId: string, ts = String(Date.now())) {
  const token = Buffer.from(sm3(`${loginId}|${ts}|${internalSecret}${internalSecret}`), "hex").toBase64();
  const query = new URLSearchParams({
    client: "iam",
    redirectUrl: redirect,
    state: "state",
    loginid: loginId,
    ts,
    token,
  });
  return `${ssoOrigin}/sso/thirdparty/iam?${query}`;
}

async function loginToken(response: Response) {
  expect(response.status).toBe(200);
  const { data } = await response.json();
  expect(response.headers.getSetCookie()[0]).toContain(`global_session=${data.token};`);
  return String(data.token);
}

function deliveredCode(sms: { message: string } | undefined, prefix = "") {
  const code = sms?.message.match(/验证码：([0-9]{6})。/u)?.[1];
  if (!code || !sms?.message.includes(`${prefix}验证码：${code}。`)) {
    throw new Error("Expected a six-digit code in the SMS provider request");
  }
  return code;
}

async function invalidSmsLogin(response: Response) {
  const body = await response.json();
  expect(response.status).toBe(400);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(response.headers.get("Retry-After")).toBeNull();
  expect(body).toEqual({ code: AuthErrorCode.InvalidVerificationCode, message: "验证码错误", data: null });
}

function wrongCode(code: string) {
  return code === "000000" ? "000001" : "000000";
}

test("account password changes work with a root Cookie and keep that session usable", async () => {
  const f = await fixture();
  const userAgent = "password-browser";
  const root = await loginToken(await f.passwordLogin(password, { "User-Agent": userAgent }));
  const changed = await f.post(
    "/auth/account/password",
    { oldPassword: password, newPassword },
    { ...f.accountHeaders(root), Authorization: "ignored-because-cookie-wins", "X-Request-ID": "self-password-change" },
  );
  expect(changed.status).toBe(200);
  expect(await changed.json()).toMatchObject({ data: true });
  const session = await f.resolveRoot(root);
  expect(session).toMatchObject({
    status: "resolved",
    value: { userSession: { amr: ["pwd"], origin: { userAgent } } },
  });
  const oldLogin = await f.passwordLogin();
  expect(oldLogin.status).toBe(400);
  await loginToken(await f.passwordLogin(newPassword));
  const audits = await f.pg.db.select().from(auditLogs);
  expect(audits.find(({ action }) => action === "self.password.change")).toMatchObject({
    sourceApp: "auth-api",
    outcome: "success",
    requestId: "self-password-change",
  });
  expect(audits.find(({ action, outcome }) => action === "auth.login.password" && outcome === "success")).toMatchObject(
    {
      actorUserId: f.userId,
      actorUsername: username,
      targetId: f.userId,
      details: { targetName: "Fixture User" },
    },
  );
});

test("account password change persists failure audit on wrong old password and serializes concurrent changes via CAS", async () => {
  const f = await fixture();
  const root = await f.issueRoot();
  const headers = f.accountHeaders(root);

  const wrong = await f.post(
    "/auth/account/password",
    { oldPassword: "WrongOldPassword-1!", newPassword },
    { ...headers, "X-Request-ID": "self-password-wrong-old" },
  );
  expect(wrong.status).toBe(400);

  const auditsAfterWrong = await f.pg.db.select().from(auditLogs);
  expect(
    auditsAfterWrong.filter(({ action, outcome }) => action === "self.password.change" && outcome === "failure"),
  ).toEqual([
    expect.objectContaining({
      sourceApp: "auth-api",
      actorUserId: f.userId,
      requestId: "self-password-wrong-old",
      details: expect.objectContaining({ reason: "invalid_old_password", targetName: "Fixture User" }),
    }),
  ]);

  const candidateA = "ConcurrentPass-A1!";
  const candidateB = "ConcurrentPass-B2!";
  const [resA, resB] = await Promise.all([
    f.post("/auth/account/password", { oldPassword: password, newPassword: candidateA }, headers),
    f.post("/auth/account/password", { oldPassword: password, newPassword: candidateB }, headers),
  ]);
  const statuses = [resA.status, resB.status].sort((left, right) => left - right);
  expect(statuses).toEqual([200, 400]);

  const winnerPassword = resA.status === 200 ? candidateA : candidateB;
  const loserPassword = resA.status === 200 ? candidateB : candidateA;
  expect((await f.passwordLogin(winnerPassword)).status).toBe(200);
  expect((await f.passwordLogin(loserPassword)).status).toBe(400);
  expect((await f.resolveRoot(root)).status).toBe("resolved");

  const finalAudits = await f.pg.db.select().from(auditLogs);
  expect(
    finalAudits.filter(({ action, outcome }) => action === "self.password.change" && outcome === "success"),
  ).toHaveLength(1);
  expect(
    finalAudits.filter(({ action, outcome }) => action === "self.password.change" && outcome === "failure"),
  ).toHaveLength(2);
});

test("only the issuing root account can spend a binding code for its phone, once", async () => {
  const f = await fixture();
  const root = await f.issueRoot();
  const other = await f.createOtherAccount();
  const headers = f.accountHeaders(root);
  const otherHeaders = { Client: "iam", Authorization: await other.issueRoot() };
  const phoneNumber = "17721462866";
  const sent = await f.sendBindingCode(` ${phoneNumber} `, headers);
  expect(sent.status).toBe(200);
  const { data } = await sent.json();
  expect(data.retryAfterSeconds).toBeGreaterThan(0);
  expect(data.retryAfterSeconds).toBeLessThanOrEqual(60);
  const code = deliveredCode(f.sms[0]);
  expect(f.sms[0]?.mobile).toBe(phoneNumber);

  const bind = (phoneNumber: string, code: string, auth: Record<string, string> = headers) =>
    f.post("/auth/account/mobile", { phoneNumber, code }, auth);
  const invalidBinding = async (response: Response) => {
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: AuthErrorCode.InvalidVerificationCode });
  };
  await invalidBinding(await bind(phoneNumber, code, otherHeaders));
  await invalidBinding(await bind("17721462867", code));
  expect((await bind(phoneNumber, "4217")).status).toBe(422);
  for (let attempt = 0; attempt < 4; attempt++) await invalidBinding(await bind(phoneNumber, wrongCode(code)));

  const [bound, duplicate] = (await Promise.all([bind(phoneNumber, code), bind(` ${phoneNumber} `, code)])).sort(
    (a, b) => a.status - b.status,
  );
  if (!bound || !duplicate) throw new Error("Expected two binding responses");
  expect(bound.status).toBe(200);
  await invalidBinding(duplicate);
  expect((await f.pg.db.query.users.findFirst({ where: { id: f.userId } }))?.mobile).toBe(phoneNumber);
  expect((await f.pg.db.query.users.findFirst({ where: { id: other.id } }))?.mobile).toBeNull();
  expect(await f.pg.db.select().from(userDocumentOutboxEntries)).toHaveLength(1);
});

test("rejects anonymous and application sessions at both binding endpoints and public bindPhone requests", async () => {
  const f = await fixture();
  const root = await f.issueRoot();
  const local = await f.issueLocalSession(root);
  const phoneNumber = "17721462866";
  const unauthorizedHeaders: Record<string, string>[] = [
    {},
    { Client: "iam" },
    { Client: "app", Cookie: `${customSsoLocalSessionCookieName("app")}=${local.sid}` },
    { Client: "app", Authorization: local.sid },
    { Client: "iam", Authorization: local.sid },
    { Client: "app", Cookie: `global_session=${root}` },
  ];
  for (const headers of unauthorizedHeaders) {
    const send = await f.sendBindingCode(phoneNumber, headers);
    const bind = await f.post("/auth/account/mobile", { phoneNumber, code: "004217" }, headers);
    expect(send.status).toBe(401);
    expect(bind.status).toBe(401);
  }
  const publicSend = await f.post("/auth/sms/send", { usage: "bindPhone", phoneNumber });
  expect(publicSend.status).toBe(422);
  expect(f.sms).toEqual([]);
});

test("binding issuance rejects invalid or occupied phones before SMS delivery and releases soft-deleted numbers", async () => {
  const f = await fixture();
  const phoneNumber = "17721462866";
  const other = await f.createOtherAccount({ mobile: phoneNumber, status: UserStatus.Pause });
  const root = await f.issueRoot();
  const headers = f.accountHeaders(root);
  const invalid = await f.sendBindingCode("1234", headers);
  const occupied = await f.sendBindingCode(phoneNumber, headers);
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ code: DirectoryErrorCode.InvalidMobile });
  expect(occupied.status).toBe(409);
  expect(await occupied.json()).toMatchObject({ code: DirectoryErrorCode.MobileAlreadyExists });
  expect(f.sms).toEqual([]);

  await f.pg.db.update(users).set({ isDelete: true }).where(eq(users.id, other.id));
  const sent = await f.sendBindingCode(phoneNumber, headers);
  expect(sent.status).toBe(200);
  expect(f.sms).toHaveLength(1);
});

test("PostgreSQL allows only one user to bind the same phone with two valid challenges", async () => {
  const f = await fixture({}, undefined, logger, { smsChallenge: { cooldownSeconds: 1 } });
  const phoneNumber = "17721462866";
  const other = await f.createOtherAccount();
  const headersA = { Client: "iam", Authorization: await f.issueRoot() };
  const headersB = { Client: "iam", Authorization: await other.issueRoot() };
  const sendA = await f.sendBindingCode(phoneNumber, headersA);
  expect(sendA.status).toBe(200);
  await expireRedisKey(f.redis, mobileCodeCooldownKey(phoneNumber), 1_000);
  const sendB = await f.sendBindingCode(phoneNumber, headersB);
  expect(sendB.status).toBe(200);
  const results = await Promise.all([
    f.post("/auth/account/mobile", { phoneNumber, code: deliveredCode(f.sms[0]) }, headersA),
    f.post("/auth/account/mobile", { phoneNumber, code: deliveredCode(f.sms[1]) }, headersB),
  ]);
  expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
  const conflict = results.find((response) => response.status === 409);
  expect(await conflict?.json()).toMatchObject({ code: DirectoryErrorCode.MobileAlreadyExists });
  const owners = await f.pg.db.query.users.findMany({ where: { mobile: phoneNumber } });
  expect(owners).toHaveLength(1);
  const outbox = await f.pg.db.select().from(userDocumentOutboxEntries);
  expect(outbox).toHaveLength(1);
});

test.each([
  { dailyLimit: 2, code: AuthErrorCode.SmsHourlyLimit, wait: 3_600 },
  { dailyLimit: 1, code: AuthErrorCode.SmsDailyLimit, wait: 86_400 },
])("binding reports $code and Retry-After once the phone quota is reached", async ({ dailyLimit, code, wait }) => {
  const f = await fixture({}, undefined, logger, { smsChallenge: { cooldownSeconds: 1, hourlyLimit: 1, dailyLimit } });
  const headers = { Client: "iam", Authorization: await f.issueRoot() };
  const send = () => f.sendBindingCode(mobile, headers);
  expect((await send()).status).toBe(200);
  const loginSend = await f.sendLoginCode();
  expect(loginSend.status).toBe(200);
  expect(loginSend.headers.get("Retry-After")).toBeNull();
  expect(await loginSend.json()).toMatchObject({ data: { retryAfterSeconds: 1 } });
  expect(f.sms).toHaveLength(1);
  await expireRedisKey(f.redis, mobileCodeCooldownKey(mobile), 1_000);

  const rejected = await send();
  expect(rejected.status).toBe(429);
  expect(await rejected.json()).toMatchObject({ code });
  expect(Number(rejected.headers.get("Retry-After"))).toBeGreaterThan(wait / 2);
  expect(Number(rejected.headers.get("Retry-After"))).toBeLessThanOrEqual(wait);
  expect(f.sms).toHaveLength(1);
});

test("binding send is limited per user across phones and root sessions before reserving the phone", async () => {
  const f = await fixture();
  const headers = { Client: "iam", Authorization: await f.issueRoot() };
  for (let suffix = 100; suffix < 110; suffix++) {
    const sent = await f.sendBindingCode(`17800000${suffix}`, headers);
    expect(sent.status).toBe(200);
  }
  const phoneNumber = "17800000110";
  const secondSession = { Client: "iam", Authorization: await f.issueRoot() };
  const limited = await f.sendBindingCode(phoneNumber, secondSession);
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ code: AuthErrorCode.SmsCooldown });
  expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect(f.sms).toHaveLength(10);

  const other = await f.createOtherAccount();
  const sent = await f.post(
    "/auth/account/mobile/send-code",
    { phoneNumber },
    {
      Client: "iam",
      Authorization: await other.issueRoot(),
    },
  );
  expect(sent.status).toBe(200);
  expect(f.sms).toHaveLength(11);
});

test("password and mobile failures count together while an existing session stays valid", async () => {
  const f = await fixture();
  const root = await loginToken(await f.passwordLogin());
  for (let attempt = 1; attempt <= 4; attempt++) {
    const invalid = await f.passwordLogin("wrong-password");
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      code: AuthErrorCode.LoginFailed,
      message: expect.stringContaining(`当前已连续失败 ${attempt} 次`),
    });
  }
  const invalidSms = await f.post("/auth/login/mobile", { phoneNumber: mobile, code: "999999" });
  expect(invalidSms.status).toBe(400);
  const invalidBody = await invalidSms.json();
  expect(invalidBody).toMatchObject({ code: AuthErrorCode.InvalidVerificationCode, message: "验证码错误" });
  const restricted = await f.post("/auth/login/mobile", { phoneNumber: mobile, code: "000000" });
  expect(restricted.status).toBe(400);
  expect(restricted.headers.getSetCookie()).toEqual([]);
  expect(restricted.headers.get("Retry-After")).toBeNull();
  expect(await restricted.json()).toEqual(invalidBody);

  expect((await f.sendLoginCode()).status).toBe(200);
  await invalidSmsLogin(
    await f.post("/auth/login/mobile", { phoneNumber: mobile, code: deliveredCode(f.sms[0], "短信登录，") }),
  );
  const deniedPassword = await f.passwordLogin();
  expect(deniedPassword.status).toBe(400);
  expect(await deniedPassword.json()).toMatchObject({ message: expect.stringContaining("最后触发方式：手机验证码") });
  const session = await f.resolveRoot(root);
  expect(session.status).toBe("resolved");
});

test("rejects an OA callback with a malformed timestamp as unprocessable", async () => {
  const f = await fixture({ NODE_ENV: "production" });

  const response = await f.auth.app.request(oaPath(username, "NaN"));

  expect(response.status).toBe(422);
  expect(response.headers.getSetCookie()).toEqual([]);
});

test("OA reuses the current root without renewing it and the legacy WeCom callback establishes a root", async () => {
  const f = await fixture({ NODE_ENV: "production" });
  const root = await f.issueRoot();
  const before = await f.resolveRoot(root);
  const oauth = new URLSearchParams({ client: "iam", redirectUrl: redirect, state: "state" });
  const oa = await f.auth.app.request(oaPath(username), { headers: { Cookie: `global_session=${root}` } });
  expect(oa.status).toBe(302);
  expect(oa.headers.getSetCookie()).toEqual([]);
  expect(oa.headers.get("Location")).toContain("/sso/authorize?");
  const after = await f.resolveRoot(root);
  if (before.status !== "resolved" || after.status !== "resolved") throw new Error("Expected to retain the root");
  expect(after.value.userSession).toEqual(before.value.userSession);

  oauth.set("code", "wechat-code");
  const userAgent = "wechat-browser";
  const wx = await f.auth.app.request(`${ssoOrigin}/sso/third-party/wx?${oauth}`, {
    headers: { "User-Agent": userAgent, "X-Request-ID": "wechat-callback" },
  });
  expect(wx.status).toBe(302);
  const location = wx.headers.get("Location");
  if (!location) throw new Error("Expected a WeCom redirect");
  const issued = new URL(location, ssoOrigin).searchParams.get("token");
  if (!issued) throw new Error("Expected a root token");
  expect(wx.headers.getSetCookie()[0]).toContain(`global_session=${issued};`);
  const rootFromWechat = await f.resolveRoot(issued);
  expect(rootFromWechat).toMatchObject({
    status: "resolved",
    value: { userSession: { amr: ["wechat"], origin: { userAgent } } },
  });
  expect(await f.redis.get("wx-code:wechat-code")).toBe(JSON.stringify({ userId: f.userId, wxId: "fixture-member" }));
  const wxCodePttl = await f.redis.pttl("wx-code:wechat-code");
  expect(wxCodePttl).toBeGreaterThan(590_000);
  expect(wxCodePttl).toBeLessThanOrEqual(600_000);
  const audits = await f.pg.db.select().from(auditLogs);
  expect(audits.filter((audit) => audit.action === "auth.login.oa")).toHaveLength(0);
  expect(audits).toContainEqual(
    expect.objectContaining({
      action: "auth.login.wechat",
      requestId: "wechat-callback",
      targetId: f.userId,
    }),
  );
});

test.each([
  { action: "revoke", after: false, expectedRoot: "resolved" },
  { action: "revoke", after: true, expectedRoot: "terminated" },
  { action: "create", after: false, expectedRoot: "terminated" },
] as const)("OA user switching preserves session state on $action failure (response lost: $after)", async (failure) => {
  const fault = { ...failure, armed: false };
  const f = await fixture({ NODE_ENV: "production" }, fault);
  const oldRoot = await f.issueRoot();
  const nextUser = "another-oa-user";
  await seedAuthUser(f.pg.db, f.redis, {
    username: nextUser,
    name: "Another OA user",
  });
  expect((await f.listRoots()).total).toBe(1);
  fault.armed = true;
  const failed = await f.auth.app.request(oaPath(nextUser), { headers: { Cookie: `global_session=${oldRoot}` } });
  if (failure.action === "revoke") expect(failed.status).toBe(503);
  else expect(failed.status).toBeGreaterThanOrEqual(500);
  expect(failed.headers.getSetCookie()).toEqual([]);
  expect(fault.armed).toBe(false);
  const previous = await f.resolveRoot(oldRoot);
  expect(previous.status).toBe(failure.expectedRoot);
  const after = await f.listRoots();
  expect(after.total).toBe(failure.expectedRoot === "resolved" ? 1 : 0);
  const audits = await f.pg.db.select().from(auditLogs);
  expect(audits.filter((audit) => audit.action === "auth.login.oa")).toHaveLength(0);
});

test("the running login endpoint uses updated session TTL for new roots and keeps existing expirations", async () => {
  const f = await fixture();
  const configuration = createSystemConfigCacheInvalidation({ redis: f.redis });
  await setSystemConfigSection(f.pg.db, "session", { userSessionTtlSeconds: 180 });
  const first = await f.passwordLogin();
  const firstToken = await loginToken(first);
  expect(first.headers.getSetCookie()[0]).toContain("Max-Age=180");
  const before = await f.resolveRoot(firstToken);

  await setSystemConfigSection(f.pg.db, "session", { userSessionTtlSeconds: 90 });
  await configuration.invalidateSection("session");
  const second = await f.passwordLogin();
  await loginToken(second);
  expect(second.headers.getSetCookie()[0]).toContain("Max-Age=90");

  const after = await f.resolveRoot(firstToken);
  if (before.status !== "resolved" || after.status !== "resolved") throw new Error("Expected the first session");
  expect(after.value.userSession.expiresAt).toBe(before.value.userSession.expiresAt);
});

test("the running login endpoint uses the updated failure threshold and restriction duration", async () => {
  const f = await fixture();
  const configuration = createSystemConfigCacheInvalidation({ redis: f.redis });
  await setSystemConfigSection(f.pg.db, "login_restriction", { failureThreshold: 4 });
  const initial = await f.passwordLogin("wrong-password");
  expect((await initial.json()).message).toContain("当前已连续失败 1 次");

  await setSystemConfigSection(f.pg.db, "login_restriction", { failureThreshold: 2, restrictionDurationSeconds: 120 });
  await configuration.invalidateSection("login_restriction");
  await f.passwordLogin("wrong-password");
  const blocked = await f.passwordLogin();
  expect(blocked.status).toBe(400);
  const state = await createRedisLoginRestrictionStore({ redis: f.redis }).getRestriction(f.userId);
  if (state === null) throw new Error("Expected a login restriction");
  expect(state.triggerMethod).toBe("password");
  expect(state.remainingMilliseconds).toBeWithin(115_000, 120_001);
});

test("the running SMS endpoint uses updated cooldown, source limit and verification attempts", async () => {
  const f = await fixture();
  const configuration = createSystemConfigCacheInvalidation({ redis: f.redis });
  await setSystemConfigSection(f.pg.db, "sms_challenge", { cooldownSeconds: 60, maxAttempts: 5 });
  const first = await f.sendLoginCode();
  expect(await first.json()).toMatchObject({ data: { retryAfterSeconds: 60 } });
  const code = deliveredCode(f.sms[0]);
  const submit = (value: string) => f.post("/auth/login/mobile", { phoneNumber: mobile, code: value });
  await invalidSmsLogin(await submit(wrongCode(code)));

  await setSystemConfigSection(f.pg.db, "sms_challenge", {
    cooldownSeconds: 23,
    maxAttempts: 1,
    sendIpRateLimit: 2,
  });
  await configuration.invalidateSection("sms_challenge");
  const second = await f.sendLoginCode("13800000001");
  expect(await second.json()).toMatchObject({ data: { retryAfterSeconds: 23 } });
  const rateLimited = await f.sendLoginCode("13800000002");
  expect(rateLimited.status).toBe(429);
  expect(await rateLimited.json()).toMatchObject({ code: AuthErrorCode.SmsSendRateLimited });
  await invalidSmsLogin(await submit(code));
});

const imageAnswer = "AC9TV3";

function createKnownImageFixture(f: Awaited<ReturnType<typeof fixture>>) {
  return createHumanVerification({
    redis: f.redis,
    clock: { now: Date.now },
    readConfig: async () => SYSTEM_CONFIG_DEFAULTS.human_verification,
    logger,
    cap: f.env.cap,
    imageCaptcha: { ...f.env.imageCaptcha, render: () => ({ answer: imageAnswer, imageBase64: "test-image" }) },
  });
}

test("the running Auth API applies Cap and image CAPTCHA switches and challenge parameters", async () => {
  const f = await fixture();
  const configuration = createSystemConfigCacheInvalidation({ redis: f.redis });
  expect((await f.sendLoginCode("13800000001")).status).toBe(200);

  await setSystemConfigSection(f.pg.db, "human_verification", {
    capEnabled: true,
    imageCaptchaEnabled: true,
    capChallengeCount: 7,
    capChallengeDifficulty: 2,
  });
  await configuration.invalidateSection("human_verification");
  const challenge = await f.post("/auth/captcha/cap/iam-sso/challenge", {});
  expect(await challenge.json()).toMatchObject({ challenge: { c: 7, d: 2 } });
  const required = await f.sendLoginCode();
  expect(required.status).toBe(400);
  const ticket = required.headers.get(IMAGE_CAPTCHA_TICKET_HEADER);
  if (ticket === null) throw new Error("Expected an image CAPTCHA ticket");
  const images = createKnownImageFixture(f);
  const { challengeId } = await images.createImageChallenge(ticket);
  const solved = await f.post("/auth/captcha/image/answer", { ticket, challengeId, answer: imageAnswer });
  expect(solved.status).toBe(200);
  const {
    data: { proof },
  } = await solved.json();
  expect(typeof proof).toBe("string");
  const pending = await f.sendLoginCode();
  const pendingTicket = pending.headers.get(IMAGE_CAPTCHA_TICKET_HEADER);
  if (pendingTicket === null) throw new Error("Expected a second image CAPTCHA ticket");
  const pendingImage = await images.createImageChallenge(pendingTicket);

  await setSystemConfigSection(f.pg.db, "human_verification", { capEnabled: true, imageCaptchaEnabled: false });
  await configuration.invalidateSection("human_verification");
  const capOnly = await f.sendLoginCode();
  expect(capOnly.status).toBe(400);
  expect(capOnly.headers.get(IMAGE_CAPTCHA_TICKET_HEADER)).toBeNull();
  const expired = await f.post("/auth/captcha/image/challenge", { ticket: pendingTicket });
  expect(expired.status).toBe(400);
  expect(await expired.json()).toMatchObject({ code: AuthErrorCode.ImageCaptchaTicketExpired });
  const lateAnswer = await f.post("/auth/captcha/image/answer", {
    ticket: pendingTicket,
    challengeId: pendingImage.challengeId,
    answer: imageAnswer,
  });
  expect(lateAnswer.status).toBe(400);
  expect(await lateAnswer.json()).toMatchObject({ code: AuthErrorCode.ImageCaptchaTicketExpired });
  const staleProof = await f.post(
    "/auth/sms/send",
    { usage: "login", phoneNumber: mobile },
    {
      [IMAGE_CAPTCHA_PROOF_HEADER]: proof,
    },
  );
  expect(staleProof.status).toBe(400);
  expect(await staleProof.json()).toMatchObject({ code: AuthErrorCode.HumanVerificationRequired });
  expect(f.sms).toHaveLength(0);
});

test("canonical recovery and CAP endpoints use the configured security and public projection", async () => {
  const f = await fixture({}, undefined, logger, { humanVerification: { capEnabled: true } });
  const status = await f.auth.app.request("/auth/client/status?clientCode=iam");
  expect(await status.json()).toMatchObject({ data: { clientCode: "iam", clientName: "iam" } });
  const lookup = await f.auth.app.request(`/auth/recovery/users/${username}/masked-mobile`);
  expect(await lookup.json()).toMatchObject({ data: { mobile: "177****2865" } });
  const challenge = await f.post("/auth/captcha/cap/iam-sso/challenge", {});
  expect(challenge.status).toBe(200);
  expect(await challenge.json()).toMatchObject({ token: expect.any(String), challenge: expect.any(Object) });
});

test("masked-mobile lookup counts distinct usernames per IP and accepts a target-bound proof", async () => {
  const f = await fixture({}, undefined, logger, { humanVerification: { capEnabled: true, lookupThreshold: 2 } });
  const dottedUsername = "name.with.dot";
  await seedAuthUser(f.pg.db, f.redis, { username: dottedUsername, mobile: "13900001234" });
  const lookup = (name: string, headers: Record<string, string> = {}) =>
    f.auth.app.request(`/auth/recovery/users/${name}/masked-mobile`, {
      headers: { "X-Forwarded-For": "192.0.2.10", ...headers },
    });

  expect(await (await lookup("absent")).json()).toMatchObject({ data: { mobile: null } });
  expect(await (await lookup("absent")).json()).toMatchObject({ data: { mobile: null } });
  const dotted = await lookup("name%252Ewith%252Edot");
  expect(await dotted.json()).toMatchObject({ data: { mobile: "139****1234" } });

  const limited = await lookup(username);
  expect(limited.status).toBe(400);
  expect(await limited.json()).toMatchObject({ code: AuthErrorCode.HumanVerificationRequired });
  const ticket = limited.headers.get(IMAGE_CAPTCHA_TICKET_HEADER);
  if (!ticket) throw new Error("Expected masked-mobile image fallback");
  expect(limited.headers.get("Cache-Control")).toBe("no-store");
  expect(limited.headers.get("Pragma")).toBe("no-cache");
  expect(limited.headers.get("Referrer-Policy")).toBe("no-referrer");

  const images = createKnownImageFixture(f);
  const { challengeId } = await images.createImageChallenge(ticket);
  const reply = await f.post("/auth/captcha/image/answer", { ticket, challengeId, answer: imageAnswer });
  const { data } = await reply.json();
  expect(data.result).toBe("verified");
  const proof = { [IMAGE_CAPTCHA_PROOF_HEADER]: data.proof };
  const wrongTarget = await lookup("absent", proof);
  expect(await wrongTarget.json()).toMatchObject({ code: AuthErrorCode.HumanVerificationRequired });
  expect(await (await lookup(username, proof)).json()).toMatchObject({ data: { mobile: "177****2865" } });
  const reused = await lookup(username, proof);
  expect(await reused.json()).toMatchObject({ code: AuthErrorCode.HumanVerificationRequired });
});

test("masked-mobile lookup preserves a missing profile error for an existing account", async () => {
  const f = await fixture();
  const unpublished = await seedUser(f.pg.db, { username: "unpublished", mobile: "13900001235" });
  const existing = await f.auth.app.request(`/auth/recovery/users/${unpublished.username}/masked-mobile`);
  expect(existing.status).toBe(404);
  expect(await existing.json()).toMatchObject({ code: DirectoryErrorCode.UserNotFound });
  const absent = await f.auth.app.request("/auth/recovery/users/absent/masked-mobile");
  expect(absent.status).toBe(200);
  expect(await absent.json()).toMatchObject({ data: { mobile: null } });
});

test("public Client status looks up dot, double dot and literal percent codes independently", async () => {
  const f = await fixture();
  const cases = [
    { clientCode: ".", clientName: "Dot", queryValue: "." },
    { clientCode: "..", clientName: "Double dot", queryValue: ".." },
    { clientCode: "%2E", clientName: "Literal %2E", queryValue: "%252E" },
  ];
  await Promise.all(cases.map(({ clientCode, clientName }) => seedClient(f.pg.db, { clientCode, clientName })));

  for (const { clientCode, clientName, queryValue } of cases) {
    const response = await f.auth.app.request(`/auth/client/status?clientCode=${queryValue}`);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ code: 200, data: { clientCode, clientName } });
  }
});

test("production rejects the former bypass value for password and SMS login", async () => {
  const bypass = "884211";
  const f = await fixture({ NODE_ENV: "production", IAM_AUTH_API_MAGIC_CODE: bypass });
  const passwordResponse = await f.passwordLogin(bypass);
  expect(passwordResponse.status).toBe(400);
  expect(await passwordResponse.json()).toMatchObject({ code: AuthErrorCode.LoginFailed });
  const mobileResponse = await f.post("/auth/login/mobile", { phoneNumber: mobile, code: bypass });
  expect(mobileResponse.status).toBe(400);
  expect(await mobileResponse.json()).toMatchObject({ code: AuthErrorCode.InvalidVerificationCode });
  expect(passwordResponse.headers.getSetCookie()).toEqual([]);
  expect(mobileResponse.headers.getSetCookie()).toEqual([]);
});

test("password and SMS credentials refresh an existing root, and switching accounts terminates the old root", async () => {
  const f = await fixture();
  const other = await f.createOtherAccount();
  const otherRoot = await other.issueRoot();
  const root = await loginToken(await f.passwordLogin(password, f.accountHeaders(otherRoot)));
  expect(root).not.toBe(otherRoot);
  expect(await f.resolveRoot(otherRoot)).toEqual({ status: "terminated" });
  const before = await f.resolveRoot(root);
  if (before.status !== "resolved") throw new Error("Expected the new root to be active");

  expect(await loginToken(await f.passwordLogin(password, f.accountHeaders(root)))).toBe(root);
  const afterPassword = await f.resolveRoot(root);
  if (afterPassword.status !== "resolved") throw new Error("Expected the password login to retain the root");
  expect(afterPassword.value.userSession.authTime).toBeGreaterThan(before.value.userSession.authTime);

  const sent = await f.sendLoginCode();
  expect(sent.status).toBe(200);
  const code = deliveredCode(f.sms[0], "短信登录，");
  expect(
    await loginToken(await f.post("/auth/login/mobile", { phoneNumber: mobile, code }, f.accountHeaders(root))),
  ).toBe(root);
  const afterSms = await f.resolveRoot(root);
  if (afterSms.status !== "resolved") throw new Error("Expected the SMS login to retain the root");
  expect(afterSms.value.userSession.authTime).toBeGreaterThan(afterPassword.value.userSession.authTime);
  expect(afterSms.value.userSession).toEqual({
    ...before.value.userSession,
    authTime: afterSms.value.userSession.authTime,
    amr: ["sms"],
  });
});

test.each([
  { after: false, previousStatus: "resolved" },
  { after: true, previousStatus: "terminated" },
] as const)(
  "password account switching delivers the new session if old revocation is unknown ($after)",
  async ({ after, previousStatus }) => {
    const fault = { action: "revoke" as const, after, armed: false };
    const f = await fixture({}, fault);
    const other = await f.createOtherAccount();
    const previous = await other.issueRoot();
    fault.armed = true;
    const root = await loginToken(await f.passwordLogin(password, f.accountHeaders(previous)));
    expect(fault.armed).toBe(false);
    expect(root).not.toBe(previous);
    expect(await f.resolveRoot(root)).toMatchObject({
      status: "resolved",
      value: { userSession: { subjectIdentifier: f.subjectIdentifier } },
    });
    expect((await f.resolveRoot(previous)).status).toBe(previousStatus);
  },
);

test("SMS login consumes a delivered code and keeps the same-phone cooldown", async () => {
  const f = await fixture();
  const sent = await f.sendLoginCode();
  expect(sent.status).toBe(200);
  const code = deliveredCode(f.sms[0], "短信登录，");
  const responses = await Promise.all([
    f.post("/auth/login/mobile", { phoneNumber: ` ${mobile} `, code }),
    f.post("/auth/login/mobile", { phoneNumber: mobile, code }),
  ]);
  const [success, replay] = responses.sort((a, b) => a.status - b.status);
  if (!success || !replay) throw new Error("Expected both login responses");
  const token = await loginToken(success);
  await invalidSmsLogin(replay);
  const session = await f.resolveRoot(token);
  expect(session).toMatchObject({ status: "resolved", value: { userSession: { amr: ["sms"] } } });
  expect(await f.redis.pttl(mobileCodeCooldownKey(mobile))).toBeGreaterThan(0);
  for (const body of [
    { usage: "login", phoneNumber: mobile },
    { usage: "password_reset", username },
  ]) {
    const cooldown = await f.post("/auth/sms/send", body);
    expect(cooldown.status).toBe(200);
    expect(cooldown.headers.get("Retry-After")).toBeNull();
    expect(await cooldown.json()).toMatchObject({ data: { retryAfterSeconds: 60 } });
  }
  expect(f.sms).toHaveLength(1);
});

test("the login endpoint consumes the exact six-digit string with leading zeros", async () => {
  const f = await fixture();
  const issuer = createSmsChallengeService({
    redis: f.redis,
    config: f.env.smsChallenge,
    readPolicy: async () => SYSTEM_CONFIG_DEFAULTS.sms_challenge,
    sender: { sendVerificationMessage: async () => true },
    random: { integer: () => 1234 },
  });
  await issuer.issue({ purpose: "login", userId: f.userId, phone: mobile });
  for (const code of [undefined, "1234", 123456, "12345a", "123456\n"]) {
    const response = await f.post("/auth/login/mobile", code === undefined ? {} : { phoneNumber: mobile, code });
    expect(response.status).toBe(422);
    expect(response.headers.getSetCookie()).toEqual([]);
  }
  const token = await loginToken(await f.post("/auth/login/mobile", { phoneNumber: mobile, code: "001234" }));
  const session = await f.resolveRoot(token);
  expect(session).toMatchObject({ status: "resolved", value: { userSession: { amr: ["sms"] } } });
});

test("unknown and paused accounts share the invalid login response and do not receive SMS", async () => {
  const f = await fixture();
  const submit = (phoneNumber: string) => f.post("/auth/login/mobile", { phoneNumber, code: "123456" });
  const accepted = await f.sendLoginCode(mobile);
  const acceptedBody = await accepted.json();
  expect(accepted.status).toBe(200);
  const code = deliveredCode(f.sms[0], "短信登录，");
  await invalidSmsLogin(await f.post("/auth/login/mobile", { phoneNumber: mobile, code: wrongCode(code) }));

  await f.pg.db.update(users).set({ status: UserStatus.Pause }).where(eq(users.id, f.userId));
  await invalidSmsLogin(await f.post("/auth/login/mobile", { phoneNumber: mobile, code }));
  for (const target of [mobile, "13800000000"]) {
    const sent = await f.sendLoginCode(target);
    expect(sent.status).toBe(200);
    expect(sent.headers.get("Retry-After")).toBeNull();
    expect(await sent.json()).toEqual(acceptedBody);
    await invalidSmsLogin(await submit(target));
  }
  expect(f.sms).toHaveLength(1);
});

test("reassigning a phone to another active account invalidates the old account's challenge", async () => {
  const f = await fixture();
  const sent = await f.sendLoginCode();
  expect(sent.status).toBe(200);
  const code = deliveredCode(f.sms[0], "短信登录，");
  const newPhone = "13800000001";
  await f.pg.db.update(users).set({ mobile: newPhone }).where(eq(users.id, f.userId));
  await seedAuthUser(f.pg.db, f.redis, {
    username: "new-mobile-owner",
    name: "New Mobile Owner",
    mobile,
  });
  for (const phoneNumber of [mobile, newPhone]) {
    await invalidSmsLogin(await f.post("/auth/login/mobile", { phoneNumber, code }));
  }
  expect((await f.listRoots()).total).toBe(0);
});

test("the fifth failed attempt burns the delivered code independently of Temporary Login Restriction", async () => {
  const f = await fixture();
  const sent = await f.sendLoginCode();
  expect(sent.status).toBe(200);
  const code = deliveredCode(f.sms[0], "短信登录，");
  for (let attempt = 0; attempt < 5; attempt++) {
    await invalidSmsLogin(await f.post("/auth/login/mobile", { phoneNumber: mobile, code: wrongCode(code) }));
  }

  const restriction = createRedisLoginRestrictionStore({ redis: f.redis });
  const cleared = await restriction.clearLoginState(f.userId);
  expect(cleared).toMatchObject({ changed: true, restriction: { triggerMethod: "mobile" } });
  await invalidSmsLogin(await f.post("/auth/login/mobile", { phoneNumber: mobile, code }));
});

test("reissuing a code resets the challenge budget and preserves the account failure history", async () => {
  const f = await fixture({}, undefined, logger, { smsChallenge: { cooldownSeconds: 1 } });
  const send = () => f.sendLoginCode();
  const submit = (code: string) => f.post("/auth/login/mobile", { phoneNumber: mobile, code });
  const first = await send();
  expect(first.status).toBe(200);
  const oldCode = deliveredCode(f.sms[0], "短信登录，");
  for (let attempt = 0; attempt < 4; attempt++) await invalidSmsLogin(await submit(wrongCode(oldCode)));
  await expireRedisKey(f.redis, mobileCodeCooldownKey(mobile), 1_000);
  const resent = await send();
  expect(resent.status).toBe(200);
  const freshCode = deliveredCode(f.sms[1], "短信登录，");
  expect(freshCode).not.toBe(oldCode);
  await invalidSmsLogin(await submit(oldCode));
  await invalidSmsLogin(await submit(freshCode));

  const restriction = createRedisLoginRestrictionStore({ redis: f.redis });
  expect(await restriction.clearLoginState(f.userId)).toMatchObject({
    changed: true,
    restriction: { triggerMethod: "mobile" },
  });
  await loginToken(await submit(freshCode));
});

test("public SMS sends mask shared phone cooldown and quota", async () => {
  const f = await fixture({}, undefined, logger, {
    smsChallenge: { cooldownSeconds: 37, hourlyLimit: 1, dailyLimit: 2 },
  });
  const login = { usage: "login", phoneNumber: ` ${mobile} ` };
  const send = (body: object) => f.post("/auth/sms/send", body);
  const accepted = async (response: Response) => {
    expect(response.status).toBe(200);
    expect(response.headers.get("Retry-After")).toBeNull();
    expect(await response.json()).toEqual({ code: 200, message: "success", data: { retryAfterSeconds: 37 } });
  };
  await accepted(await send(login));
  const requests = [
    login,
    { usage: "password_reset", username },
    { usage: "login", phoneNumber: "13800000000" },
    { usage: "password_reset", username: "unknown-account" },
  ];
  for (const request of requests) await accepted(await send(request));
  await expireRedisKey(f.redis, mobileCodeCooldownKey(mobile), 37_000);
  for (const request of requests) await accepted(await send(request));

  expect(f.sms).toHaveLength(1);
  expect(await f.redis.zcard(`sms-challenge-quota:${mobile}`)).toBe(1);
  expect(await f.redis.zcard("sms-challenge-quota:13800000000")).toBe(0);
});

test("public SMS spends an image proof before delivering and auditing a login code", async () => {
  const f = await fixture({}, undefined, logger, { humanVerification: { capEnabled: true } });
  const request = { usage: "login", phoneNumber: mobile };
  const required = await f.post("/auth/sms/send", request);
  expect(required.status).toBe(400);
  expect(f.sms).toHaveLength(0);
  const ticket = required.headers.get(IMAGE_CAPTCHA_TICKET_HEADER);
  if (!ticket) throw new Error("Expected SMS image fallback");

  const { challengeId } = await createKnownImageFixture(f).createImageChallenge(ticket);
  const answer = await f.post("/auth/captcha/image/answer", { ticket, challengeId, answer: imageAnswer });
  const { data } = await answer.json();
  expect(data.result).toBe("verified");
  const headers = { [IMAGE_CAPTCHA_PROOF_HEADER]: data.proof, "X-Request-Id": "sms-with-proof" };
  const accepted = await f.post("/auth/sms/send", request, headers);
  expect(accepted.status).toBe(200);
  expect(f.sms).toEqual([expect.objectContaining({ mobile })]);

  const replay = await f.post("/auth/sms/send", request, headers);
  expect(await replay.json()).toMatchObject({ code: AuthErrorCode.HumanVerificationRequired });
  expect(f.sms).toHaveLength(1);
  const audits = await f.pg.db.select().from(auditLogs).where(eq(auditLogs.action, "auth.sms_code.send"));
  expect(audits).toMatchObject([
    {
      outcome: "success",
      requestId: "sms-with-proof",
      targetCode: "177****2865",
      details: { usage: "login", phoneNumber: "177****2865" },
    },
  ]);
});

test.each(["login", "password_reset"] as const)("public %s SMS hides a provider failure", async (usage) => {
  const fixtureLogger = pino({ enabled: false });
  const warn = spyOn(fixtureLogger, "warn");
  const f = await fixture({}, undefined, fixtureLogger, {
    smsChallenge: { cooldownSeconds: 37 },
    smsProviderResultCode: "ERROR",
  });
  const send = (target: { phoneNumber: string; username: string }) => f.post("/auth/sms/send", { usage, ...target });
  const failed = await send({ phoneNumber: mobile, username });
  const absent = await send({ phoneNumber: "13800000000", username: "absent" });
  for (const response of [failed, absent]) {
    expect(response.status).toBe(200);
    expect(response.headers.get("Retry-After")).toBeNull();
    expect(await response.json()).toEqual({ code: 200, message: "success", data: { retryAfterSeconds: 37 } });
  }
  expect(f.sms).toHaveLength(1);
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({
      event: SystemLogEvent.PublicSmsDeliveryUnconfirmed,
      usage,
      code: AuthErrorCode.SmsSendFailed,
    }),
    "public SMS delivery unconfirmed",
  );
  expect(await f.pg.db.select().from(auditLogs)).toEqual([]);
});

test.each([false, true])("bounds login sends per source with trusted proxy enabled: %s", async (trustedProxy) => {
  const f = await fixture(trustedProxy ? { IAM_AUTH_API_TRUSTED_PROXY_CIDRS: "127.0.0.1/32" } : {});
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, server) => f.auth.app.fetch(request, { peerIp: server.requestIP(request)?.address }),
  });
  try {
    const send = (forwarded: string, realIp: string, phoneNumber: string) =>
      fetch(new URL("/auth/sms/send", server.url), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": forwarded, "X-Real-IP": realIp },
        body: JSON.stringify({ usage: "login", phoneNumber }),
      });
    for (let attempt = 1; attempt <= 10; attempt++) {
      const response = await send(
        `203.0.113.${attempt}`,
        trustedProxy ? "198.51.100.1" : `198.51.100.${attempt}`,
        "13800000000",
      );
      expect(response.status).toBe(200);
    }
    const blocked = await send("203.0.113.11", trustedProxy ? "198.51.100.1" : "198.51.100.11", mobile);
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ code: AuthErrorCode.SmsSendRateLimited });
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(Number(blocked.headers.get("Retry-After"))).toBeLessThanOrEqual(60);
    expect(f.sms).toHaveLength(0);

    if (trustedProxy) {
      const allowed = await send("203.0.113.11", "198.51.100.2", mobile);
      expect(allowed.status).toBe(200);
      expect(f.sms).toHaveLength(1);
    }
  } finally {
    await server.stop(true);
  }
});

test("the public SMS verification route is absent for every legacy usage", async () => {
  const f = await fixture();
  for (const usage of ["login", "resetPassword", "bindPhone"]) {
    const response = await f.post("/auth/sms/verify", { usage, username, phoneNumber: mobile, code: "000000" });
    expect(response.status).toBe(404);
  }
});

test("malformed codes and weak passwords leave the six-digit recovery challenge usable", async () => {
  const f = await fixture();
  const code = await issueRecoveryCode(f);
  const submit = (body: object) => f.post("/auth/recovery/password-reset", { username, code, newPassword, ...body });
  for (let attempt = 0; attempt < 5; attempt++) {
    const malformed = await submit({ code: "1234" });
    expect(malformed.status).toBe(400);
    const weak = await submit({ newPassword: "onlyletters" });
    expect(weak.status).toBe(400);
    expect(await weak.json()).toMatchObject({ code: DirectoryErrorCode.WeakPassword });
  }
  const reset = await submit({ phoneNumber: "177****2865" });
  expect(reset.status).toBe(200);
  await loginToken(await f.passwordLogin(newPassword));
});

test("reissuing a code preserves the recovery budget without restricting login", async () => {
  const f = await fixture();
  const first = await issueRecoveryCode(f);
  const invalid = async (code: string) => {
    const response = await f.resetPassword(code);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: AuthErrorCode.InvalidVerificationCode, message: "验证码错误" });
  };
  for (let attempt = 0; attempt < 5; attempt++) await invalid(wrongCode(first));
  await invalid(first);
  await expireRedisKey(f.redis, mobileCodeCooldownKey(mobile), 60_000);
  const code = await issueRecoveryCode(f);
  for (let attempt = 0; attempt < 4; attempt++) await invalid(wrongCode(code));

  const limited = await f.resetPassword(code);
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ code: AuthErrorCode.RecoveryRateLimited });
  expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
  await loginToken(await f.passwordLogin());
});

test("password reset requires a one-use human-verification proof for the recovery account", async () => {
  const secret = "test-password-reset-image-captcha-secret";
  const f = await fixture({ IAM_AUTH_API_CAP_SECRET: secret }, undefined, logger, {
    humanVerification: { capEnabled: true },
  });
  const body = { username, code: "1234", newPassword: "weak" };
  const required = await f.post("/auth/recovery/password-reset", body);
  expect(required.status).toBe(400);
  expect(await required.json()).toMatchObject({ code: AuthErrorCode.HumanVerificationRequired });
  const ticket = required.headers.get(IMAGE_CAPTCHA_TICKET_HEADER);
  if (!ticket) throw new Error("Expected password reset image fallback");
  expect(required.headers.get("Cache-Control")).toBe("no-store");

  const images = createKnownImageFixture(f);
  const { challengeId } = await images.createImageChallenge(ticket);
  const answered = await f.post("/auth/captcha/image/answer", { ticket, challengeId, answer: imageAnswer });
  expect(answered.status).toBe(200);
  const { data } = await answered.json();
  expect(data.result).toBe("verified");
  expect(typeof data.proof).toBe("string");
  const headers = { [IMAGE_CAPTCHA_PROOF_HEADER]: data.proof };
  const wrongAccount = await f.post("/auth/recovery/password-reset", { ...body, username: "other" }, headers);
  expect(await wrongAccount.json()).toMatchObject({ code: AuthErrorCode.HumanVerificationRequired });
  const withProof = await f.post("/auth/recovery/password-reset", body, headers);
  expect(await withProof.json()).toMatchObject({ code: AuthErrorCode.InvalidVerificationCode });
  const reused = await f.post("/auth/recovery/password-reset", body, headers);
  expect(await reused.json()).toMatchObject({ code: AuthErrorCode.HumanVerificationRequired });
});

async function issueRecoveryCode(f: Awaited<ReturnType<typeof fixture>>) {
  const sent = await f.post("/auth/sms/send", { usage: "password_reset", username });
  expect(sent.status).toBe(200);
  return deliveredCode(f.sms.at(-1));
}

test("a recovery code resets the password once and revokes all captured roots and ClientSessions", async () => {
  const f = await fixture();
  const root = await f.issueRoot();
  const secondRoot = await f.issueRoot();
  const local = await f.issueLocalSession(root);
  const code = await issueRecoveryCode(f);
  const submit = () =>
    f.post(
      "/auth/recovery/password-reset",
      { username, code, newPassword, phoneNumber: mobile },
      { Cookie: `global_session=${root}` },
    );
  const [first, second] = await Promise.all([submit(), submit()]);
  const [reset, replay] = first.status < second.status ? [first, second] : [second, first];
  expect(reset.status).toBe(200);
  expect(replay.status).toBe(400);
  expect(await replay.json()).toMatchObject({ code: AuthErrorCode.InvalidVerificationCode });
  expect(await reset.json()).toMatchObject({
    data: { passwordReset: true, sessionRevocation: "complete", revocationAudit: "recorded" },
  });
  const updated = await f.pg.db.query.users.findFirst({ where: { id: f.userId } });
  expect(updated?.accessVersion).toBe(2);
  expect((await f.resolveRoot(root)).status).toBe("terminated");
  expect((await f.resolveRoot(secondRoot)).status).toBe("terminated");
  const fromClient = await f.post(
    "/auth/account/password",
    { oldPassword: newPassword, newPassword: password },
    {
      Client: "app",
      Cookie: `${customSsoLocalSessionCookieName("app")}=${local.sid}`,
    },
  );
  expect(fromClient.status).toBe(401);
  const audit = await f.pg.db.select().from(auditLogs);
  expect(audit.filter(({ action, outcome }) => action === "auth.password.reset" && outcome === "success")).toHaveLength(
    1,
  );
  expect(audit).toContainEqual(
    expect.objectContaining({
      action: "auth.password.reset.revoke_sessions",
      outcome: "success",
      details: expect.objectContaining({ revoked: 3, failed: 0, unknown: 0, unfinished: 0 }),
    }),
  );
});

test("recovery send limits the observed source before touching the target phone cooldown", async () => {
  const f = await fixture({ IAM_AUTH_API_TRUSTED_PROXY_CIDRS: "10.0.0.7/32" });
  const send = (name: string, peerIp: string, claimedIp: string) =>
    f.post(
      "/auth/sms/send",
      { usage: "password_reset", username: name },
      {
        "X-Real-IP": claimedIp,
        "X-Forwarded-For": claimedIp,
      },
      peerIp,
    );
  for (let attempt = 1; attempt <= 20; attempt++) {
    const response = await send("unknown-account", "192.0.2.11", `198.51.100.${attempt}`);
    expect(response.status).toBe(200);
  }
  const limited = await send(username, "192.0.2.11", "198.51.100.21");
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ code: "SMS.SOURCE_LIMIT" });
  expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect(f.sms).toHaveLength(0);

  const sent = await send(username, "10.0.0.7", "192.0.2.12");
  expect(sent.status).toBe(200);
  expect(f.sms).toHaveLength(1);
  const forwardedLimited = await send(username, "10.0.0.7", "192.0.2.11");
  expect(await forwardedLimited.json()).toMatchObject({ code: "SMS.SOURCE_LIMIT" });
});

test("recovery send accepts repeated requests uniformly for bound, unknown and unbound accounts", async () => {
  const f = await fixture({}, undefined, logger, { smsChallenge: { cooldownSeconds: 37 } });
  await f.createOtherAccount();
  expect((await f.post("/auth/sms/send", { usage: "resetPassword", username })).status).toBe(422);
  const send = (name: string) =>
    f.post("/auth/sms/send", { usage: "password_reset", username: name, phoneNumber: "13900000000" });
  for (const name of [username, "unknown-account", "second-auth-fixture-user"]) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const accepted = await send(name);
      expect(accepted.status).toBe(200);
      expect(accepted.headers.get("Retry-After")).toBeNull();
      expect(await accepted.json()).toEqual({ code: 200, message: "success", data: { retryAfterSeconds: 37 } });
    }
  }
  expect(f.sms).toEqual([expect.objectContaining({ mobile, message: expect.stringContaining("找回密码") })]);
  const audits = await f.pg.db.select().from(auditLogs).where(eq(auditLogs.action, "auth.sms_code.send"));
  expect(audits).toMatchObject([
    {
      outcome: "success",
      targetCode: "177****2865",
      details: { usage: "password_reset", username, phoneNumber: "177****2865" },
    },
  ]);
});

test.each([
  { label: "disabled", patch: { status: UserStatus.Disable } },
  { label: "deleted", patch: { isDelete: true } },
  { label: "rebound", patch: { mobile: "13900000000" } },
])("rejects a password reset when the account was $label while the row was locked", async ({ patch }) => {
  const f = await fixture();
  const code = await issueRecoveryCode(f);
  const outcome = await f.pg.db.transaction(async (tx) => {
    await tx.update(users).set(patch).where(eq(users.id, f.userId));
    const submission = f.resetPassword(code);
    // The API can read the previous binding while this transaction holds its row lock.
    // Wait for the code to be spent, then publish the competing account change.
    await waitForCondition(async () => (await f.redis.keys("sms-challenge:*")).length === 0, {
      timeoutMs: 3_000,
      description: "recovery challenge consumption before releasing the row lock",
    });
    return { submission };
  });
  const reset = await outcome.submission;
  expect(reset.status).toBe(400);
  expect(await reset.json()).toMatchObject({ code: AuthErrorCode.InvalidVerificationCode });
  const audits = await f.pg.db.select().from(auditLogs).where(eq(auditLogs.action, "auth.password.reset"));
  expect(audits.filter(({ outcome }) => outcome === "success")).toHaveLength(0);
});

test("a zero-row password update neither reports success nor writes a success audit", async () => {
  const f = await fixture();
  const code = await issueRecoveryCode(f);
  await f.pg.db.execute(sql`CREATE FUNCTION skip_recovery_password_update() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`);
  try {
    await f.pg.db.execute(sql`CREATE TRIGGER skip_recovery_password_update BEFORE UPDATE OF password ON ${users}
      FOR EACH ROW EXECUTE FUNCTION skip_recovery_password_update()`);
    const reset = await f.resetPassword(code);
    expect(reset.status).toBe(400);
    expect(await reset.json()).toMatchObject({ code: AuthErrorCode.InvalidVerificationCode });
    await loginToken(await f.passwordLogin());
    const audits = await f.pg.db.select().from(auditLogs).where(eq(auditLogs.action, "auth.password.reset"));
    expect(audits).toHaveLength(0);
  } finally {
    await f.pg.db.execute(sql`DROP FUNCTION skip_recovery_password_update() CASCADE`);
  }
});

async function rejectAuditInsert(
  { pg: { db } }: Awaited<ReturnType<typeof fixture>>,
  action: "auth.password.reset" | "auth.password.reset.revoke_sessions",
) {
  const args =
    action === "auth.password.reset"
      ? sql`'auth.password.reset', 'success'`
      : sql`'auth.password.reset.revoke_sessions', 'any'`;
  await db.transaction(async (tx) => {
    await tx.execute(sql`CREATE FUNCTION reject_recovery_audit_insert() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.action = TG_ARGV[0] AND (TG_ARGV[1] <> 'success' OR NEW.outcome = 'success') THEN
          RAISE EXCEPTION 'forced audit write failure';
        END IF;
        RETURN NEW;
      END $$`);
    await tx.execute(sql`CREATE TRIGGER reject_recovery_audit_insert BEFORE INSERT ON ${auditLogs}
      FOR EACH ROW EXECUTE FUNCTION reject_recovery_audit_insert(${args})`);
  });
  return () => db.execute(sql`DROP FUNCTION reject_recovery_audit_insert() CASCADE`);
}

test("a failed password audit rolls back the password and spends the challenge", async () => {
  const logs: Record<string, unknown>[] = [];
  const fixtureLogger = pino({ level: "warn" }, { write: (line) => logs.push(JSON.parse(line)) });
  const f = await fixture({}, undefined, fixtureLogger);
  const root = await f.issueRoot();
  const code = await issueRecoveryCode(f);
  const restoreAudit = await rejectAuditInsert(f, "auth.password.reset");
  try {
    const reset = await f.resetPassword(code);
    expect(reset.status).toBe(500);
    const failure = logs.find((line) => line.statusCode === 500 && line.path === "/auth/recovery/password-reset");
    expect(failure).toBeDefined();
    expect(failure).not.toHaveProperty("err");
    expect((await f.resolveRoot(root)).status).toBe("resolved");
    const unchanged = await f.pg.db.query.users.findFirst({ where: { id: f.userId } });
    expect(unchanged?.accessVersion).toBe(1);
    await loginToken(await f.passwordLogin());
  } finally {
    await restoreAudit();
  }
  const retry = await f.resetPassword(code);
  expect(retry.status).toBe(400);
  expect(await retry.json()).toMatchObject({ code: AuthErrorCode.InvalidVerificationCode });
  const resend = await f.post("/auth/sms/send", { usage: "password_reset", username });
  expect(resend.status).toBe(200);
  expect(resend.headers.get("Retry-After")).toBeNull();
  expect(f.sms).toHaveLength(1);
});

test.each([
  { after: false, confirmedFailure: true, status: "resolved", failed: 1, unknown: 0 },
  { after: true, confirmedFailure: false, status: "terminated", failed: 0, unknown: 1 },
] as const)("retains the committed password with $failed failed and $unknown unknown revocations", async (expected) => {
  const fault = { ...expected, action: "revoke" as const, armed: false };
  const f = await fixture({}, fault);
  const root = await f.issueRoot();
  const otherRoot = await f.issueRoot();
  const code = await issueRecoveryCode(f);
  fault.armed = true;
  const reset = await f.resetPassword(code);
  expect(reset.status).toBe(200);
  expect(await reset.json()).toMatchObject({
    data: { passwordReset: true, sessionRevocation: "incomplete", revocationAudit: "recorded" },
  });
  const statuses = await Promise.all([f.resolveRoot(root), f.resolveRoot(otherRoot)]);
  const expectedStatuses = [expected.status, "terminated"] as const;
  expect(statuses.map(({ status }) => status).sort()).toEqual([...expectedStatuses].sort());
  await loginToken(await f.passwordLogin(newPassword));
  const audits = await f.pg.db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.action, "auth.password.reset.revoke_sessions"));
  expect(audits).toHaveLength(1);
  expect(audits[0]?.outcome).toBe("failure");
  expect(audits[0]?.details).toEqual({
    reason: "password_reset",
    targetName: "Fixture User",
    revoked: 1,
    failed: expected.failed,
    unknown: expected.unknown,
    unfinished: 1,
    captureFailed: false,
    batchUnconfirmed: false,
  });
});

test.each([
  {
    action: "revoke",
    after: false,
    confirmedFailure: true,
    audit: "failed",
    revocation: "incomplete",
    changed: false,
    maybe: false,
  },
  {
    action: "revoke",
    after: true,
    confirmedFailure: false,
    audit: "failed_after_effect",
    revocation: "incomplete",
    changed: false,
    maybe: true,
  },
  {
    action: "revoke",
    after: false,
    confirmedFailure: false,
    audit: "failed_after_effect",
    revocation: "complete",
    changed: true,
    maybe: false,
  },
  {
    action: "capture",
    after: false,
    confirmedFailure: false,
    audit: "failed",
    revocation: "incomplete",
    changed: false,
    maybe: false,
  },
] as const)("reports $audit when revocation is $revocation and audit storage fails", async (expected) => {
  const logs: Record<string, unknown>[] = [];
  const fixtureLogger = pino({ level: "warn" }, { write: (line) => logs.push(JSON.parse(line)) });
  const fault = { ...expected, armed: false };
  const f = await fixture({}, fault, fixtureLogger);
  const original = await f.issueRoot();
  const code = await issueRecoveryCode(f);
  fault.armed = expected.action === "capture" || expected.confirmedFailure || expected.after;
  const restoreAudit = await rejectAuditInsert(f, "auth.password.reset.revoke_sessions");
  try {
    const reset = await f.resetPassword(code);
    expect(reset.status).toBe(200);
    expect(await reset.json()).toMatchObject({
      data: { passwordReset: true, sessionRevocation: expected.revocation, revocationAudit: expected.audit },
    });
    if (expected.action === "capture") expect((await f.resolveRoot(original)).status).toBe("resolved");
    await loginToken(await f.passwordLogin(newPassword));
    const event =
      expected.audit === "failed"
        ? "auth.password_reset.revocation_audit_failed"
        : "auth.password_reset.revocation_audit_failed_after_effect";
    const logged = logs.find((line) => line.event === event);
    expect(logged).toMatchObject({
      sourceApp: "auth-api",
      targetUserId: f.userId,
      changed: expected.changed,
      effectMayHaveOccurred: expected.maybe,
      captureFailed: expected.action === "capture",
      batchUnconfirmed: false,
    });
    expect(logged).not.toHaveProperty("err");
    const audits = await f.pg.db.select().from(auditLogs).where(eq(auditLogs.action, "auth.password.reset"));
    expect(audits).toContainEqual(expect.objectContaining({ outcome: "success" }));
  } finally {
    await restoreAudit();
  }
});

test("a PostgreSQL connection failure leaves Redis health available and readiness unavailable", async () => {
  const env = authTestEnv("postgresql://fixture:fixture@127.0.0.1:1/unavailable");
  const auth = await createAuthApiApp({ env, logger });
  getRedis().registerStopExecutor(auth.close);
  const health = await auth.app.request("/health");
  const ready = await auth.app.request("/ready");
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({ status: "ok" });
  expect(ready.status).toBe(503);
  expect(await ready.json()).toEqual({ status: "unavailable" });
});

test("an independent SMS Redis disconnect makes only readiness unavailable", async () => {
  const composition = await createAuthApiComposition({
    env: authTestEnv(getDatabase().databaseUrl),
    logger,
  });
  getRedis().registerStopExecutor(composition.close);
  const app = createApp(appConfig, {
    env: composition.env,
    logger: composition.logger,
    routes: composition.routes,
    middlewares: {},
  });
  let ready = await app.request("/ready");
  for (let attempt = 0; ready.status !== 200 && attempt < 10; attempt++) {
    await Bun.sleep(25);
    ready = await app.request("/ready");
  }
  expect(ready.status).toBe(200);

  composition.runtime.smsChallengeRedis.disconnect();
  const health = await app.request("/health");
  const unavailable = await app.request("/ready");
  expect(health.status).toBe(200);
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ status: "unavailable" });
});
