import { afterEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createAuthApiApp } from "@auth-api/app";
import { createAuthApiComposition } from "@auth-api/composition";
import { createApiPasswordHasher } from "@auth-api/composition/runtime/password-hasher";
import { createImageCaptchaService } from "@auth-api/services/human-verification/image-captcha.service";
import { createSmsChallengeService } from "@auth-api/services/sms-challenge/sms-challenge.service";
import createApp from "@iam/api-core/core/create-app";
import { customSsoLocalSessionCookieName } from "@iam/api-core/http/custom-sso-transport";
import { createClientSnapshots } from "@iam/client-snapshot/composition";
import { createClientSecretAuthenticator } from "@iam/client-snapshot/credentials";
import { createPermittedClientSubjectProjectionService } from "@iam/client-subject-projection";
import {
  ApiErrorCode,
  ClientSsoCallbackType,
  ClientSsoProtocol,
  IMAGE_CAPTCHA_PROOF_HEADER,
  IMAGE_CAPTCHA_TICKET_HEADER,
  SubjectClaim,
  UserStatus,
  UserType,
} from "@iam/contracts";
import {
  createCustomSsoAuthorization,
  createCustomSsoOperations,
  createSsoRedirectUrlValidator,
} from "@iam/custom-sso";
import { createClientSnapshotRepository } from "@iam/db/client-snapshot";
import { auditLogs, clients, userDocumentOutboxEntries, users } from "@iam/db/schema";
import { useDrizzlePostgresTestHarness } from "@iam/db/testing";
import { publishUserDocument } from "@iam/documents/testing";
import { createSubjectFactsReader, createSubjectFactsRedisCache } from "@iam/documents/user";
import { createLoginCredential } from "@iam/login-credential";
import { createRedisLoginRestrictionStore } from "@iam/login-restriction/redis";
import { createSessionKernel } from "@iam/session-kernel";
import {
  createSubjectAccessBarrier,
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@iam/subject-access";
import { createRedisSubjectAccessStore, createSubjectAccessBootstrap } from "@iam/subject-access/redis";
import { createSubjectAccessSessionRevocation } from "@iam/subject-access/session-kernel";
import { eq, sql } from "drizzle-orm";
import Redis from "ioredis";
import pino from "pino";
import { sm2, sm3 } from "sm-crypto";
import appConfig from "~auth-api/app.config";
import { authTestEnv, internalOrigin } from "../support/auth-env.fixture";
import { authRedis, resetAuthApiRedisTestDatabase } from "../support/redis.fixture";

const getDatabase = useDrizzlePostgresTestHarness();
const username = "auth-fixture-user";
const password = "Fixture1-old";
const newPassword = "Fixture2-new";
const mobile = "17721462865";
const redirect = "https://app.example.test/callback";
const logger = pino({ enabled: false });
const internalSecret = "internal-fixture";
afterEach(resetAuthApiRedisTestDatabase);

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
) {
  const pg = getDatabase();
  const keys = sm2.generateKeyPairHex();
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
          return Response.json({ resultCode: "0000", resultInfo: "ok", result: "" });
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
  authRedis.registerStopExecutor(auth.close);
  const redis = new Redis(env.redis);
  authRedis.registerClient(redis);
  const subjectIdentifier = randomUUID();
  const [user] = await pg.db
    .insert(users)
    .values({
      username,
      name: "Fixture User",
      subjectIdentifier,
      status: UserStatus.Enable,
      userType: UserType.Formal,
      password: await createApiPasswordHasher(4).hashPassword(password),
      mobile,
      wxId: "fixture-member",
    })
    .returning({ id: users.id });
  if (!user) throw new Error("Fixture account was not created");
  await publishUserDocument(pg.db, user.id);
  await createSubjectAccessBootstrap({ redis, random: { uuid: randomUUID } }).seedMany(
    [{ subjectIdentifier, state: "enabled" }],
    new Date(),
  );
  for (const clientCode of ["iam", "app", "other-app"]) {
    await pg.db.insert(clients).values({
      clientCode,
      clientName: clientCode,
      clientSecret: internalSecret,
      ssoEnabled: true,
      extAttributes: {},
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackType: ClientSsoCallbackType.Managed,
        validRedirectUrls: [redirect],
        subjectClaims: [SubjectClaim.SubjectIdentifier],
      },
    });
  }
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis,
    ...env.sessionKernel,
    assertOperationActive: requireSubjectAccessOperation,
  });
  const barrier = createSubjectAccessBarrier({
    store: createRedisSubjectAccessStore({ redis }),
    clock: { nowDate: () => new Date() },
    random: { uuid: randomUUID },
  });
  const operations: ReturnType<typeof createSubjectAccessOperations> = createSubjectAccessOperations({
    barrier,
    revocation: createSubjectAccessSessionRevocation(kernel, { run: (callback) => operations.run(callback) }),
  });
  const resolveRoot = (token: string) =>
    operations.run((operation) => kernel.forOperation(operation).resolveUserSession(token));
  const listRoots = () =>
    operations.run((operation) =>
      kernel.forOperation(operation).listSessions({ kind: "userSession", offset: 0, limit: 10 }),
    );

  function post(path: string, body: object, headers: Record<string, string> = {}, peerIp?: string) {
    return auth.app.request(
      `${internalOrigin}${path}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      },
      { peerIp },
    );
  }

  function passwordLogin(input = password, accountName = username) {
    const credential = createLoginCredential({
      username: accountName,
      password: input,
      kid: "fixture",
      publicKey: keys.publicKey,
      now: Date.now(),
      nonce: randomUUID(),
    });
    return post("/auth/login/password", { credential });
  }

  async function createOtherAccount({
    mobile,
    status = UserStatus.Enable,
  }: {
    mobile?: string;
    status?: UserStatus;
  } = {}) {
    const accountName = "second-auth-fixture-user";
    const subjectIdentifier = randomUUID();
    const [created] = await pg.db
      .insert(users)
      .values({
        username: accountName,
        name: "Second Fixture User",
        subjectIdentifier,
        status,
        userType: UserType.Formal,
        password: await createApiPasswordHasher(4).hashPassword(password),
        mobile,
      })
      .returning({ id: users.id });
    if (!created) throw new Error("Second fixture account was not created");
    await publishUserDocument(pg.db, created.id);
    await createSubjectAccessBootstrap({ redis, random: { uuid: randomUUID } }).seedMany(
      [{ subjectIdentifier, state: status === UserStatus.Enable ? "enabled" : "disabled" }],
      new Date(),
    );
    return { id: created.id, login: () => passwordLogin(password, accountName) };
  }

  async function issueLocalSession(root: string) {
    const snapshots = createClientSnapshots({ redis, source: createClientSnapshotRepository(pg.db) });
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
      managed: { logger, audit: { recordAuditLog: async () => {} } },
    });
    const granted = await operations.run((operation) =>
      authorization.forOperation(operation).authorize({
        clientCode: "app",
        redirectUrl: redirect,
        globalSessionToken: root,
      }),
    );
    if (granted.kind !== "granted") throw new Error("Expected managed authorization");
    return await operations.run((operation) =>
      custom.forOperation(operation).completeCallback({
        clientCode: "app",
        code: granted.code,
        redirectUrl: redirect,
      }),
    );
  }

  return {
    auth,
    env,
    pg,
    redis,
    userId: user.id,
    subjectIdentifier,
    post,
    passwordLogin,
    createOtherAccount,
    sms,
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
  return `${internalOrigin}/sso/thirdparty/iam?${query}`;
}

async function loginToken(response: Response) {
  expect(response.status).toBe(200);
  const { data } = await response.json();
  expect(response.headers.getSetCookie()[0]).toContain(`global_session=${data.token};`);
  return String(data.token);
}

function bindingCode(sms: { message: string } | undefined) {
  const code = sms?.message.match(/验证码：([0-9]{6})。/u)?.[1];
  if (!code) throw new Error("Expected a six-digit code in the SMS provider request");
  return code;
}

async function invalidSmsLogin(response: Response) {
  const body = await response.json();
  expect(response.status).toBe(400);
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(response.headers.get("Retry-After")).toBeNull();
  expect(body).toEqual({ code: ApiErrorCode.InvalidVerificationCode, message: "验证码错误", data: null });
}

function deliveredLoginCode(sms: { message: string } | undefined) {
  const code = sms?.message.match(/短信登录，验证码：([0-9]{6})。/u)?.[1];
  if (!code) throw new Error("Expected a six-digit login code in the SMS provider request");
  return code;
}

function wrongCode(code: string) {
  return code === "000000" ? "000001" : "000000";
}

test("account password changes work with a root Cookie and keep that session usable", async () => {
  const f = await fixture();
  const root = await loginToken(await f.passwordLogin());
  const changed = await f.post(
    "/auth/account/password",
    { oldPassword: password, newPassword },
    {
      Client: "iam",
      Cookie: `global_session=${root}`,
      Authorization: "ignored-because-cookie-wins",
    },
  );
  expect(changed.status).toBe(200);
  expect(await changed.json()).toMatchObject({ data: true });
  const session = await f.resolveRoot(root);
  expect(session.status).toBe("resolved");
  const oldLogin = await f.passwordLogin();
  expect(oldLogin.status).toBe(400);
  await loginToken(await f.passwordLogin(newPassword));
  const audits = await f.pg.db.select().from(auditLogs);
  expect(audits.some((audit) => audit.action === "self.password.change" && audit.sourceApp === "auth-api")).toBe(true);
});

test("a root session can request a binding code and spend it only once", async () => {
  const f = await fixture();
  const root = await loginToken(await f.passwordLogin());
  const headers = { Client: "iam", Cookie: `global_session=${root}` };
  const phoneNumber = "17721462866";
  const sent = await f.post("/auth/account/mobile/send-code", { phoneNumber: ` ${phoneNumber} ` }, headers);
  expect(sent.status).toBe(200);
  const { data } = await sent.json();
  expect(data.retryAfterSeconds).toBeGreaterThan(0);
  expect(data.retryAfterSeconds).toBeLessThanOrEqual(60);
  const code = bindingCode(f.sms[0]);
  expect(f.sms[0]?.mobile).toBe(phoneNumber);

  const responses = await Promise.all([
    f.post("/auth/account/mobile", { phoneNumber: ` ${phoneNumber} `, code }, headers),
    f.post("/auth/account/mobile", { phoneNumber, code }, headers),
  ]);
  expect(responses.map((response) => response.status).sort()).toEqual([200, 400]);
  const rejected = responses.find((response) => response.status === 400);
  expect(await rejected?.json()).toMatchObject({ code: ApiErrorCode.InvalidVerificationCode });
  const recorded = await f.pg.db.query.users.findFirst({ where: { id: f.userId } });
  expect(recorded?.mobile).toBe(phoneNumber);
  const outbox = await f.pg.db.select().from(userDocumentOutboxEntries);
  expect(outbox).toHaveLength(1);
});

test("rejects anonymous and application sessions at both binding endpoints and public bindPhone requests", async () => {
  const f = await fixture();
  const root = await loginToken(await f.passwordLogin());
  const local = await f.issueLocalSession(root);
  const phoneNumber = "17721462866";
  const unauthorizedHeaders: Record<string, string>[] = [
    {},
    { Client: "iam" },
    { Client: "app", Cookie: `${customSsoLocalSessionCookieName("app")}=${local.token}` },
    { Client: "app", Authorization: local.token },
    { Client: "iam", Authorization: local.token },
    { Client: "app", Cookie: `global_session=${root}` },
  ];
  for (const headers of unauthorizedHeaders) {
    const send = await f.post("/auth/account/mobile/send-code", { phoneNumber }, headers);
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
  const root = await loginToken(await f.passwordLogin());
  const headers = { Client: "iam", Cookie: `global_session=${root}` };
  const invalid = await f.post("/auth/account/mobile/send-code", { phoneNumber: "1234" }, headers);
  const occupied = await f.post("/auth/account/mobile/send-code", { phoneNumber }, headers);
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ code: ApiErrorCode.InvalidMobile });
  expect(occupied.status).toBe(409);
  expect(await occupied.json()).toMatchObject({ code: ApiErrorCode.MobileAlreadyExists });
  expect(f.sms).toEqual([]);

  await f.pg.db.update(users).set({ isDelete: true }).where(eq(users.id, other.id));
  const sent = await f.post("/auth/account/mobile/send-code", { phoneNumber }, headers);
  expect(sent.status).toBe(200);
  expect(f.sms).toHaveLength(1);
});

test("OpenAPI describes the IAM root session boundary and the six-digit binding proof", async () => {
  const f = await fixture();
  const response = await f.auth.app.request("/auth/doc");
  expect(response.status).toBe(200);
  const document = await response.json();
  const security = [{ IamRootSessionCookie: [] }, { IamRootSessionAuthorization: [] }];
  expect(document.paths["/auth/account/mobile"].post).toMatchObject({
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
  expect(document.paths["/auth/account/mobile/send-code"].post).toMatchObject({
    security,
    responses: { "429": { headers: { "Retry-After": { schema: { type: "integer" } } } } },
  });
  expect(document.components.securitySchemes.IamRootSessionCookie).toMatchObject({
    in: "cookie",
    name: "global_session",
  });
});

test("a binding challenge can only be used for its issuing user and phone", async () => {
  const f = await fixture();
  const phoneNumber = "17721462866";
  const other = await f.createOtherAccount();
  const headersA = { Client: "iam", Authorization: await loginToken(await f.passwordLogin()) };
  const headersB = { Client: "iam", Authorization: await loginToken(await other.login()) };
  const sent = await f.post("/auth/account/mobile/send-code", { phoneNumber }, headersA);
  expect(sent.status).toBe(200);
  const code = bindingCode(f.sms[0]);

  const wrongUser = await f.post("/auth/account/mobile", { phoneNumber, code }, headersB);
  const wrongPhone = await f.post("/auth/account/mobile", { phoneNumber: "17721462867", code }, headersA);
  for (const response of [wrongUser, wrongPhone]) {
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: ApiErrorCode.InvalidVerificationCode });
  }
  const bound = await f.post("/auth/account/mobile", { phoneNumber, code }, headersA);
  expect(bound.status).toBe(200);
  const recorded = await f.pg.db.query.users.findFirst({ where: { id: other.id } });
  expect(recorded?.mobile).toBeNull();
});

test.each([
  { attempts: 4, expectedStatus: 200 },
  { attempts: 5, expectedStatus: 400 },
])("a correct binding code returns $expectedStatus after $attempts errors", async ({ attempts, expectedStatus }) => {
  const f = await fixture();
  const root = await loginToken(await f.passwordLogin());
  const headers = { Client: "iam", Cookie: `global_session=${root}` };
  const phoneNumber = "17721462866";
  const sent = await f.post("/auth/account/mobile/send-code", { phoneNumber }, headers);
  expect(sent.status).toBe(200);
  const code = bindingCode(f.sms[0]);
  const wrong = code === "000000" ? "000001" : "000000";
  const malformed = await f.post("/auth/account/mobile", { phoneNumber, code: "4217" }, headers);
  expect(malformed.status).toBe(422);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const rejected = await f.post("/auth/account/mobile", { phoneNumber, code: wrong }, headers);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ code: ApiErrorCode.InvalidVerificationCode });
  }
  const result = await f.post("/auth/account/mobile", { phoneNumber, code }, headers);
  expect(result.status).toBe(expectedStatus);
  if (expectedStatus === 400) expect(await result.json()).toMatchObject({ code: ApiErrorCode.InvalidVerificationCode });
});

test("PostgreSQL allows only one user to bind the same phone with two valid challenges", async () => {
  const f = await fixture({ IAM_AUTH_API_SMS_OTP_COOLDOWN_SECONDS: "1" });
  const phoneNumber = "17721462866";
  const other = await f.createOtherAccount();
  const headersA = { Client: "iam", Authorization: await loginToken(await f.passwordLogin()) };
  const headersB = { Client: "iam", Authorization: await loginToken(await other.login()) };
  const sendA = await f.post("/auth/account/mobile/send-code", { phoneNumber }, headersA);
  expect(sendA.status).toBe(200);
  await Bun.sleep(1_100);
  const sendB = await f.post("/auth/account/mobile/send-code", { phoneNumber }, headersB);
  expect(sendB.status).toBe(200);
  const results = await Promise.all([
    f.post("/auth/account/mobile", { phoneNumber, code: bindingCode(f.sms[0]) }, headersA),
    f.post("/auth/account/mobile", { phoneNumber, code: bindingCode(f.sms[1]) }, headersB),
  ]);
  expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
  const conflict = results.find((response) => response.status === 409);
  expect(await conflict?.json()).toMatchObject({ code: ApiErrorCode.MobileAlreadyExists });
  const owners = await f.pg.db.query.users.findMany({ where: { mobile: phoneNumber } });
  expect(owners).toHaveLength(1);
  const outbox = await f.pg.db.select().from(userDocumentOutboxEntries);
  expect(outbox).toHaveLength(1);
});

test("a binding send and a public login send share the same phone cooldown", async () => {
  const f = await fixture();
  const headers = { Client: "iam", Authorization: await loginToken(await f.passwordLogin()) };
  const sent = await f.post("/auth/account/mobile/send-code", { phoneNumber: mobile }, headers);
  expect(sent.status).toBe(200);
  const loginSend = await f.post("/auth/sms/send", { phoneNumber: mobile, usage: "login" });
  expect(loginSend.status).toBe(200);
  expect(await loginSend.json()).toMatchObject({ data: { retryAfterSeconds: 60 } });
  expect(loginSend.headers.get("Retry-After")).toBeNull();
  expect(f.sms).toHaveLength(1);
});

test.each([
  { dailyLimit: "2", code: ApiErrorCode.SmsHourlyLimit, wait: 3_600 },
  { dailyLimit: "1", code: ApiErrorCode.SmsDailyLimit, wait: 86_400 },
])("binding reports $code and Retry-After once the phone quota is reached", async ({ dailyLimit, code, wait }) => {
  const f = await fixture({
    IAM_AUTH_API_SMS_OTP_COOLDOWN_SECONDS: "1",
    IAM_AUTH_API_SMS_OTP_HOURLY_LIMIT: "1",
    IAM_AUTH_API_SMS_OTP_DAILY_LIMIT: dailyLimit,
  });
  const headers = { Client: "iam", Authorization: await loginToken(await f.passwordLogin()) };
  const phoneNumber = "17721462866";
  const sent = await f.post("/auth/account/mobile/send-code", { phoneNumber }, headers);
  expect(sent.status).toBe(200);
  await Bun.sleep(1_100);

  const rejected = await f.post("/auth/account/mobile/send-code", { phoneNumber }, headers);
  expect(rejected.status).toBe(429);
  expect(await rejected.json()).toMatchObject({ code });
  expect(Number(rejected.headers.get("Retry-After"))).toBeGreaterThan(wait / 2);
  expect(Number(rejected.headers.get("Retry-After"))).toBeLessThanOrEqual(wait);
  expect(f.sms).toHaveLength(1);
});

test("binding send is limited per user across phones and root sessions before reserving the phone", async () => {
  const f = await fixture();
  const headers = { Client: "iam", Authorization: await loginToken(await f.passwordLogin()) };
  for (let suffix = 100; suffix < 110; suffix++) {
    const sent = await f.post("/auth/account/mobile/send-code", { phoneNumber: `17800000${suffix}` }, headers);
    expect(sent.status).toBe(200);
  }
  const phoneNumber = "17800000110";
  const secondSession = { Client: "iam", Authorization: await loginToken(await f.passwordLogin()) };
  const limited = await f.post("/auth/account/mobile/send-code", { phoneNumber }, secondSession);
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ code: ApiErrorCode.SmsCooldown });
  expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect(f.sms).toHaveLength(10);

  const other = await f.createOtherAccount();
  const sent = await f.post(
    "/auth/account/mobile/send-code",
    { phoneNumber },
    {
      Client: "iam",
      Authorization: await loginToken(await other.login()),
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
      code: ApiErrorCode.LoginFailed,
      message: expect.stringContaining(`当前已连续失败 ${attempt} 次`),
    });
  }
  const invalidSms = await f.post("/auth/login/mobile", { phoneNumber: mobile, code: "999999" });
  expect(invalidSms.status).toBe(400);
  const invalidBody = await invalidSms.json();
  expect(invalidBody).toMatchObject({ code: ApiErrorCode.InvalidVerificationCode, message: "验证码错误" });
  const restricted = await f.post("/auth/login/mobile", { phoneNumber: mobile, code: "000000" });
  expect(restricted.status).toBe(400);
  expect(restricted.headers.getSetCookie()).toEqual([]);
  expect(restricted.headers.get("Retry-After")).toBeNull();
  expect(await restricted.json()).toEqual(invalidBody);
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
  const root = await loginToken(await f.passwordLogin());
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
  const wx = await f.auth.app.request(`${internalOrigin}/sso/third-party/wx?${oauth}`);
  expect(wx.status).toBe(302);
  const issued = new URL(wx.headers.get("Location")!, internalOrigin).searchParams.get("token");
  expect(issued).toBeTruthy();
  expect(wx.headers.getSetCookie()[0]).toContain(`global_session=${issued};`);
  const rootFromWechat = await f.resolveRoot(issued!);
  expect(rootFromWechat.status).toBe("resolved");
  const audits = await f.pg.db.select().from(auditLogs);
  expect(audits.filter((audit) => audit.action === "auth.login.oa")).toHaveLength(0);
});

test.each([
  { action: "revoke", after: false, expectedRoot: "resolved" },
  { action: "revoke", after: true, expectedRoot: "terminated" },
  { action: "create", after: false, expectedRoot: "terminated" },
] as const)("OA user switching preserves session state on $action failure (response lost: $after)", async (failure) => {
  const fault = { ...failure, armed: false };
  const f = await fixture({ NODE_ENV: "production" }, fault);
  const oldRoot = await loginToken(await f.passwordLogin());
  const nextUser = "another-oa-user";
  const subjectIdentifier = randomUUID();
  const [user] = await f.pg.db
    .insert(users)
    .values({
      username: nextUser,
      name: "Another OA user",
      subjectIdentifier,
      status: UserStatus.Enable,
      userType: UserType.Formal,
    })
    .returning({ id: users.id });
  if (!user) throw new Error("Expected secondary OA account");
  await publishUserDocument(f.pg.db, user.id);
  await createSubjectAccessBootstrap({ redis: f.redis, random: { uuid: randomUUID } }).seedMany(
    [{ subjectIdentifier, state: "enabled" }],
    new Date(),
  );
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

test("canonical recovery and CAP endpoints use the configured security and public projection", async () => {
  const f = await fixture({ IAM_AUTH_API_CAP_ENABLED: "true" });
  const status = await f.auth.app.request("/auth/client/status?clientCode=iam");
  expect(await status.json()).toMatchObject({ data: { clientCode: "iam", clientName: "iam" } });
  const lookup = await f.auth.app.request(`/auth/recovery/users/${username}/masked-mobile`);
  expect(await lookup.json()).toMatchObject({ data: { mobile: "177****2865" } });
  const challenge = await f.post("/auth/captcha/cap/iam-sso/challenge", {});
  expect(challenge.status).toBe(200);
  expect(await challenge.json()).toMatchObject({ token: expect.any(String), challenge: expect.any(Object) });
});

test("public Client status looks up dot, double dot and literal percent codes independently", async () => {
  const f = await fixture();
  const cases = [
    { clientCode: ".", clientName: "Dot", queryValue: "." },
    { clientCode: "..", clientName: "Double dot", queryValue: ".." },
    { clientCode: "%2E", clientName: "Literal %2E", queryValue: "%252E" },
  ];
  await f.pg.db.insert(clients).values(
    cases.map(({ clientCode, clientName }) => ({
      clientCode,
      clientName,
      clientSecret: internalSecret,
      extAttributes: {},
    })),
  );

  for (const { clientCode, clientName, queryValue } of cases) {
    const response = await f.auth.app.request(`/auth/client/status?clientCode=${queryValue}`);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ code: 200, data: { clientCode, clientName } });
  }
});

test("mobile login rejects a request without credentials", async () => {
  const f = await fixture();
  const response = await f.post("/auth/login/mobile", {});
  expect(response.status).toBe(422);
});

test.each(["1234", 123456, "12345a", "123456\n"])("rejects malformed SMS credentials: %j", async (code) => {
  const f = await fixture();
  const response = await f.post("/auth/login/mobile", { phoneNumber: mobile, code });
  expect(response.status).toBe(422);
  expect(response.headers.getSetCookie()).toEqual([]);
});

test("production rejects the former bypass value for password and SMS login", async () => {
  const bypass = "884211";
  const f = await fixture({ NODE_ENV: "production", IAM_AUTH_API_MAGIC_CODE: bypass });
  const passwordResponse = await f.passwordLogin(bypass);
  expect(passwordResponse.status).toBe(400);
  expect(await passwordResponse.json()).toMatchObject({ code: ApiErrorCode.LoginFailed });
  const mobileResponse = await f.post("/auth/login/mobile", { phoneNumber: mobile, code: bypass });
  expect(mobileResponse.status).toBe(400);
  expect(await mobileResponse.json()).toMatchObject({ code: ApiErrorCode.InvalidVerificationCode });
  expect(passwordResponse.headers.getSetCookie()).toEqual([]);
  expect(mobileResponse.headers.getSetCookie()).toEqual([]);
});

test("SMS login consumes a delivered code and keeps the same-phone cooldown", async () => {
  const f = await fixture();
  const sent = await f.post("/auth/sms/send", { usage: "login", phoneNumber: mobile });
  expect(sent.status).toBe(200);
  const code = deliveredLoginCode(f.sms[0]);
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
  const cooldownKey = `mobile-code-cooldown:${mobile}`;
  expect(await f.redis.pttl(cooldownKey)).toBeGreaterThan(0);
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
  // Seed the exact edge-case value through the real challenge service; the HTTP app still uses production wiring.
  const issuer = createSmsChallengeService({
    redis: f.redis,
    config: f.env.smsChallenge,
    sender: { sendVerificationMessage: async () => true },
    random: { integer: () => 1234 },
  });
  await issuer.issue({ purpose: "login", userId: f.userId, phone: mobile });
  const malformed = await f.post("/auth/login/mobile", { phoneNumber: mobile, code: "1234" });
  expect(malformed.status).toBe(422);
  const token = await loginToken(await f.post("/auth/login/mobile", { phoneNumber: mobile, code: "001234" }));
  const session = await f.resolveRoot(token);
  expect(session).toMatchObject({ status: "resolved", value: { userSession: { amr: ["sms"] } } });
});

test("unknown and paused accounts share the invalid login response and do not receive SMS", async () => {
  const f = await fixture();
  const send = (phoneNumber: string) => f.post("/auth/sms/send", { usage: "login", phoneNumber });
  const submit = (phoneNumber: string) => f.post("/auth/login/mobile", { phoneNumber, code: "123456" });
  const accepted = await send(mobile);
  const acceptedBody = await accepted.json();
  expect(accepted.status).toBe(200);
  const code = deliveredLoginCode(f.sms[0]);
  await invalidSmsLogin(await f.post("/auth/login/mobile", { phoneNumber: mobile, code: wrongCode(code) }));

  for (const target of [mobile, "13800000000", "13800000000"]) {
    const sent = await send(target);
    expect(sent.status).toBe(200);
    expect(sent.headers.get("Retry-After")).toBeNull();
    expect(await sent.json()).toEqual(acceptedBody);
  }

  await f.pg.db.update(users).set({ status: UserStatus.Pause }).where(eq(users.id, f.userId));
  await invalidSmsLogin(await f.post("/auth/login/mobile", { phoneNumber: mobile, code }));
  for (const target of [mobile, "13800000000"]) {
    const sent = await send(target);
    const body = await sent.json();
    expect(sent.status).toBe(200);
    expect(sent.headers.get("Retry-After")).toBe(accepted.headers.get("Retry-After"));
    expect(body).toEqual(acceptedBody);
    await invalidSmsLogin(await submit(target));
  }
  expect(f.sms).toHaveLength(1);
});

test("reassigning a phone to another active account invalidates the old account's challenge", async () => {
  const f = await fixture();
  const sent = await f.post("/auth/sms/send", { usage: "login", phoneNumber: mobile });
  expect(sent.status).toBe(200);
  const code = deliveredLoginCode(f.sms[0]);
  const newPhone = "13800000001";
  await f.pg.db.update(users).set({ mobile: newPhone }).where(eq(users.id, f.userId));
  const subjectIdentifier = randomUUID();
  const [newOwner] = await f.pg.db
    .insert(users)
    .values({
      username: "new-mobile-owner",
      name: "New Mobile Owner",
      subjectIdentifier,
      mobile,
      status: UserStatus.Enable,
      userType: UserType.Formal,
    })
    .returning({ id: users.id });
  if (!newOwner) throw new Error("Expected the new phone owner");
  await publishUserDocument(f.pg.db, newOwner.id);
  await createSubjectAccessBootstrap({ redis: f.redis, random: { uuid: randomUUID } }).seedMany(
    [{ subjectIdentifier, state: "enabled" }],
    new Date(),
  );
  for (const phoneNumber of [mobile, newPhone]) {
    await invalidSmsLogin(await f.post("/auth/login/mobile", { phoneNumber, code }));
  }
  expect((await f.listRoots()).total).toBe(0);
});

test("the fifth failed attempt burns the delivered code independently of Temporary Login Restriction", async () => {
  const f = await fixture();
  const sent = await f.post("/auth/sms/send", { usage: "login", phoneNumber: mobile });
  expect(sent.status).toBe(200);
  const code = deliveredLoginCode(f.sms[0]);
  for (let attempt = 0; attempt < 5; attempt++) {
    await invalidSmsLogin(await f.post("/auth/login/mobile", { phoneNumber: mobile, code: wrongCode(code) }));
  }

  const restriction = createRedisLoginRestrictionStore({ redis: f.redis });
  const cleared = await restriction.clearLoginState(f.userId);
  expect(cleared).toMatchObject({ changed: true, restriction: { triggerMethod: "mobile" } });
  await invalidSmsLogin(await f.post("/auth/login/mobile", { phoneNumber: mobile, code }));
});

test("reissuing a code resets the challenge budget and preserves the account failure history", async () => {
  const f = await fixture({ IAM_AUTH_API_SMS_OTP_COOLDOWN_SECONDS: "1" });
  const send = () => f.post("/auth/sms/send", { usage: "login", phoneNumber: mobile });
  const submit = (code: string) => f.post("/auth/login/mobile", { phoneNumber: mobile, code });
  const first = await send();
  expect(first.status).toBe(200);
  const oldCode = deliveredLoginCode(f.sms[0]);
  for (let attempt = 0; attempt < 4; attempt++) await invalidSmsLogin(await submit(wrongCode(oldCode)));
  await Bun.sleep(1100);
  const resent = await send();
  expect(resent.status).toBe(200);
  const freshCode = deliveredLoginCode(f.sms[1]);
  expect(freshCode).not.toBe(oldCode);
  await invalidSmsLogin(await submit(oldCode));
  await invalidSmsLogin(await submit(freshCode));

  const restriction = createRedisLoginRestrictionStore({ redis: f.redis });
  const cleared = await restriction.clearLoginState(f.userId);
  expect(cleared).toMatchObject({ changed: true, restriction: { triggerMethod: "mobile" } });
  await loginToken(await submit(freshCode));
});

test("issuing a new code during Temporary Login Restriction leaves the restriction in effect", async () => {
  const f = await fixture();
  for (let attempt = 0; attempt < 5; attempt++) {
    await invalidSmsLogin(await f.post("/auth/login/mobile", { phoneNumber: mobile, code: "123456" }));
  }
  const sent = await f.post("/auth/sms/send", { usage: "login", phoneNumber: mobile });
  expect(sent.status).toBe(200);
  const code = deliveredLoginCode(f.sms[0]);
  await invalidSmsLogin(await f.post("/auth/login/mobile", { phoneNumber: mobile, code }));
});

test.each([
  { dailyLimit: "2", window: "hourly" },
  { dailyLimit: "1", window: "daily" },
])("public SMS sends retain the $window quota and the uniform response", async ({ dailyLimit }) => {
  const f = await fixture({
    IAM_AUTH_API_SMS_OTP_COOLDOWN_SECONDS: "37",
    IAM_AUTH_API_SMS_OTP_HOURLY_LIMIT: "1",
    IAM_AUTH_API_SMS_OTP_DAILY_LIMIT: dailyLimit,
  });
  const send = (body: object) => f.post("/auth/sms/send", body);
  const known = [
    { usage: "login", phoneNumber: ` ${mobile} ` },
    { usage: "password_reset", username },
  ] as const;
  const unknown = [
    { usage: "login", phoneNumber: "13800000000" },
    { usage: "password_reset", username: "unknown-account" },
  ];
  const first = await send(known[0]);
  expect(first.status).toBe(200);
  expect(first.headers.get("Retry-After")).toBeNull();
  const body = await first.json();
  expect(body).toMatchObject({ data: { retryAfterSeconds: 37 } });

  for (const request of [...unknown, ...known]) {
    const duringCooldown = await send(request);
    expect(duringCooldown.status).toBe(200);
    expect(duringCooldown.headers.get("Retry-After")).toBeNull();
    expect(await duringCooldown.json()).toEqual(body);
  }
  await f.redis.del(`mobile-code-cooldown:${mobile}`);
  for (const request of [...unknown, ...known]) {
    const atQuota = await send(request);
    expect(atQuota.status).toBe(200);
    expect(atQuota.headers.get("Retry-After")).toBeNull();
    expect(await atQuota.json()).toEqual(body);
  }

  expect(f.sms).toHaveLength(1);
  expect(await f.redis.zcard(`sms-challenge-quota:${mobile}`)).toBe(1);
  expect(await f.redis.zcard("sms-challenge-quota:13800000000")).toBe(0);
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
    expect(await blocked.json()).toMatchObject({ code: ApiErrorCode.SmsSendRateLimited });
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
  const sent = await f.post("/auth/sms/send", { usage: "password_reset", username });
  expect(sent.status).toBe(200);
  const code = f.sms[0]?.message.match(/验证码：([0-9]{6})。/u)?.[1];
  if (!code) throw new Error("Expected a six-digit recovery code in the SMS provider request");
  const submit = (body: object) => f.post("/auth/recovery/password-reset", { username, code, newPassword, ...body });
  for (let attempt = 0; attempt < 5; attempt++) {
    const malformed = await submit({ code: "1234" });
    expect(malformed.status).toBe(400);
    const weak = await submit({ newPassword: "onlyletters" });
    expect(weak.status).toBe(400);
    expect(await weak.json()).toMatchObject({ code: ApiErrorCode.WeakPassword });
  }
  const reset = await submit({ phoneNumber: "177****2865" });
  expect(reset.status).toBe(200);
  await loginToken(await f.passwordLogin(newPassword));
});

test("reissuing a code preserves the recovery budget without restricting login", async () => {
  const f = await fixture();
  let code = await issueRecoveryCode(f);
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt === 5) {
      await f.redis.pexpire(`mobile-code-cooldown:${mobile}`, 0);
      code = await issueRecoveryCode(f);
    }
    const wrongCode = code === "000000" ? "111111" : "000000";
    const failure = await f.post("/auth/recovery/password-reset", { username, code: wrongCode, newPassword });
    expect(failure.status).toBe(400);
    expect(await failure.json()).toMatchObject({ code: ApiErrorCode.InvalidVerificationCode });
  }
  const limited = await f.post("/auth/recovery/password-reset", { username, code, newPassword });
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ code: ApiErrorCode.RecoveryRateLimited });
  expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
  await loginToken(await f.passwordLogin());
});

test("password reset requires a one-use human-verification proof for the recovery account", async () => {
  const secret = "test-password-reset-image-captcha-secret";
  const f = await fixture({ IAM_AUTH_API_CAP_ENABLED: "true", IAM_AUTH_API_CAP_SECRET: secret });
  const body = { username, code: "1234", newPassword: "weak" };
  const required = await f.post("/auth/recovery/password-reset", body);
  expect(required.status).toBe(400);
  expect(await required.json()).toMatchObject({ code: ApiErrorCode.HumanVerificationRequired });
  const ticket = required.headers.get(IMAGE_CAPTCHA_TICKET_HEADER);
  if (!ticket) throw new Error("Expected password reset image fallback");
  expect(required.headers.get("Cache-Control")).toBe("no-store");

  const images = createImageCaptchaService({
    redis: f.redis,
    clock: { now: Date.now },
    enabled: true,
    secret,
    render: () => ({ answer: "AC9TV3", imageBase64: "test-image" }),
  });
  const { challengeId } = await images.createChallenge(ticket);
  const answered = await f.post("/auth/captcha/image/answer", { ticket, challengeId, answer: "AC9TV3" });
  expect(answered.status).toBe(200);
  const { data } = await answered.json();
  expect(data.result).toBe("verified");
  expect(typeof data.proof).toBe("string");
  const headers = { [IMAGE_CAPTCHA_PROOF_HEADER]: data.proof };
  const wrongAccount = await f.post("/auth/recovery/password-reset", { ...body, username: "other" }, headers);
  expect(await wrongAccount.json()).toMatchObject({ code: ApiErrorCode.HumanVerificationRequired });
  const withProof = await f.post("/auth/recovery/password-reset", body, headers);
  expect(await withProof.json()).toMatchObject({ code: ApiErrorCode.InvalidVerificationCode });
  const reused = await f.post("/auth/recovery/password-reset", body, headers);
  expect(await reused.json()).toMatchObject({ code: ApiErrorCode.HumanVerificationRequired });
});

async function issueRecoveryCode(f: Awaited<ReturnType<typeof fixture>>) {
  const sent = await f.post("/auth/sms/send", { usage: "password_reset", username });
  expect(sent.status).toBe(200);
  const code = f.sms.at(-1)?.message.match(/验证码：([0-9]{6})。/u)?.[1];
  if (!code) throw new Error("Expected a six-digit recovery code in the SMS provider request");
  return code;
}

test("password reset revokes all captured roots, including the submitting root and its ClientSession", async () => {
  const f = await fixture();
  const root = await loginToken(await f.passwordLogin());
  const secondRoot = await loginToken(await f.passwordLogin());
  const local = await f.issueLocalSession(root);
  const code = await issueRecoveryCode(f);
  const reset = await f.post(
    "/auth/recovery/password-reset",
    { username, code, newPassword },
    {
      Cookie: `global_session=${root}`,
    },
  );
  expect(reset.status).toBe(200);
  expect(await reset.json()).toMatchObject({
    data: { passwordReset: true, sessionRevocation: "complete", revocationAudit: "recorded" },
  });
  expect((await f.resolveRoot(root)).status).toBe("terminated");
  expect((await f.resolveRoot(secondRoot)).status).toBe("terminated");
  const fromClient = await f.post(
    "/auth/account/password",
    { oldPassword: newPassword, newPassword: password },
    {
      Client: "app",
      Cookie: `${customSsoLocalSessionCookieName("app")}=${local.token}`,
    },
  );
  expect(fromClient.status).toBe(401);
  const audit = await f.pg.db.select().from(auditLogs);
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

test("a recovery challenge can reset the password only once under concurrent submission", async () => {
  const f = await fixture();
  const code = await issueRecoveryCode(f);
  const submit = () => f.post("/auth/recovery/password-reset", { username, code, newPassword, phoneNumber: mobile });
  const [first, second] = await Promise.all([submit(), submit()]);
  expect([first.status, second.status].sort()).toEqual([200, 400]);
  const audits = await f.pg.db.select().from(auditLogs).where(eq(auditLogs.action, "auth.password.reset"));
  expect(audits.filter(({ outcome }) => outcome === "success")).toHaveLength(1);
});

test("the fifth incorrect recovery submission spends the issued code", async () => {
  const f = await fixture();
  const code = await issueRecoveryCode(f);
  for (const candidate of [...Array<string>(5).fill(code === "000000" ? "111111" : "000000"), code]) {
    const response = await f.post("/auth/recovery/password-reset", { username, code: candidate, newPassword });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: ApiErrorCode.InvalidVerificationCode, message: "验证码错误" });
  }
  await loginToken(await f.passwordLogin());
});

test("recovery send accepts repeated requests uniformly for bound, unknown and unbound accounts", async () => {
  const f = await fixture({ IAM_AUTH_API_SMS_OTP_COOLDOWN_SECONDS: "37" });
  await f.createOtherAccount();
  const send = (name: string) => f.post("/auth/sms/send", { usage: "password_reset", username: name });
  for (const name of [username, "unknown-account", "second-auth-fixture-user"]) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const accepted = await send(name);
      expect(accepted.status).toBe(200);
      expect(accepted.headers.get("Retry-After")).toBeNull();
      expect(await accepted.json()).toEqual({ code: 200, message: "success", data: { retryAfterSeconds: 37 } });
    }
  }
  expect(f.sms).toEqual([expect.objectContaining({ mobile })]);
});

test("recovery sending uses the account's bound phone even if the client suggests another", async () => {
  const f = await fixture();
  const legacy = await f.post("/auth/sms/send", { usage: "resetPassword", username });
  expect(legacy.status).toBe(422);
  const sent = await f.post("/auth/sms/send", { usage: "password_reset", username, phoneNumber: "13900000000" });
  expect(sent.status).toBe(200);
  expect(f.sms).toEqual([expect.objectContaining({ mobile, message: expect.stringContaining("找回密码") })]);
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
    const submission = f.post("/auth/recovery/password-reset", { username, code, newPassword });
    // The API can read the previous binding while this transaction holds its row lock.
    // Wait for the code to be spent, then publish the competing account change.
    const deadline = Date.now() + 3_000;
    while ((await f.redis.keys("sms-challenge:*")).length > 0) {
      if (Date.now() >= deadline) throw new Error("Password reset did not consume the challenge before the row lock");
      await Bun.sleep(10);
    }
    return { submission };
  });
  const reset = await outcome.submission;
  expect(reset.status).toBe(400);
  expect(await reset.json()).toMatchObject({ code: ApiErrorCode.InvalidVerificationCode });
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
    const reset = await f.post("/auth/recovery/password-reset", { username, code, newPassword });
    expect(reset.status).toBe(400);
    expect(await reset.json()).toMatchObject({ code: ApiErrorCode.InvalidVerificationCode });
    await loginToken(await f.passwordLogin());
    const audits = await f.pg.db.select().from(auditLogs).where(eq(auditLogs.action, "auth.password.reset"));
    expect(audits).toHaveLength(0);
  } finally {
    await f.pg.db.execute(sql`DROP FUNCTION skip_recovery_password_update() CASCADE`);
  }
});

async function rejectAuditInsert(f: Awaited<ReturnType<typeof fixture>>, action: string) {
  await f.pg.db.execute(sql`CREATE FUNCTION reject_recovery_audit_insert() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.action = TG_ARGV[0] AND (TG_ARGV[1] <> 'success' OR NEW.outcome = 'success') THEN
        RAISE EXCEPTION 'forced audit write failure';
      END IF;
      RETURN NEW;
    END $$`);
  try {
    if (action === "auth.password.reset") {
      await f.pg.db.execute(sql`CREATE TRIGGER reject_recovery_audit_insert BEFORE INSERT ON ${auditLogs}
        FOR EACH ROW EXECUTE FUNCTION reject_recovery_audit_insert('auth.password.reset', 'success')`);
    } else {
      await f.pg.db.execute(sql`CREATE TRIGGER reject_recovery_audit_insert BEFORE INSERT ON ${auditLogs}
        FOR EACH ROW EXECUTE FUNCTION reject_recovery_audit_insert('auth.password.reset.revoke_sessions', 'any')`);
    }
  } catch (error) {
    await f.pg.db.execute(sql`DROP FUNCTION reject_recovery_audit_insert() CASCADE`);
    throw error;
  }
  return async () => {
    await f.pg.db.execute(sql`DROP FUNCTION reject_recovery_audit_insert() CASCADE`);
  };
}

test("a failed password audit rolls back the password and spends the challenge", async () => {
  const logs: Record<string, unknown>[] = [];
  const fixtureLogger = pino({ level: "warn" }, { write: (line) => logs.push(JSON.parse(line)) });
  const f = await fixture({}, undefined, fixtureLogger);
  const root = await loginToken(await f.passwordLogin());
  const code = await issueRecoveryCode(f);
  const restoreAudit = await rejectAuditInsert(f, "auth.password.reset");
  try {
    const reset = await f.post("/auth/recovery/password-reset", { username, code, newPassword });
    expect(reset.status).toBe(500);
    const failure = logs.find((line) => line.statusCode === 500 && line.path === "/auth/recovery/password-reset");
    expect(failure).toBeDefined();
    expect(failure).not.toHaveProperty("err");
    expect((await f.resolveRoot(root)).status).toBe("resolved");
    await loginToken(await f.passwordLogin());
  } finally {
    await restoreAudit();
  }
  const retry = await f.post("/auth/recovery/password-reset", { username, code, newPassword });
  expect(retry.status).toBe(400);
  expect(await retry.json()).toMatchObject({ code: ApiErrorCode.InvalidVerificationCode });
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
  const root = await loginToken(await f.passwordLogin());
  const otherRoot = await loginToken(await f.passwordLogin());
  const code = await issueRecoveryCode(f);
  fault.armed = true;
  const reset = await f.post("/auth/recovery/password-reset", { username, code, newPassword });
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
  const original = await loginToken(await f.passwordLogin());
  const code = await issueRecoveryCode(f);
  fault.armed = expected.action === "capture" || expected.confirmedFailure || expected.after;
  const restoreAudit = await rejectAuditInsert(f, "auth.password.reset.revoke_sessions");
  try {
    const reset = await f.post("/auth/recovery/password-reset", { username, code, newPassword });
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
  authRedis.registerStopExecutor(auth.close);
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
  authRedis.registerStopExecutor(composition.close);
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
