import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { createClientAdmin, createClientRepository } from "@backend/directory/client/admin";
import { createAdminUserCommands } from "@backend/directory/user/admin";
import { createAuthUserFacts } from "@backend/directory/user/auth-facts";
import { createUserFacts } from "@backend/directory/user/facts";
import { createSmsChallengeService } from "@backend/identity/authentication/sms-challenge";
import { createBackchannelLogoutDispatcher } from "@backend/identity/backchannel-logout";
import { createPublicCredentialOperations } from "@backend/identity/credentials";
import {
  cleanupExpiredSessionStorage,
  revokeAllUserSessions,
  revokeClientSessionsByClientCode,
  revokeUserSessionsExcept,
} from "@backend/identity/session-kernel/postgres";
import { createAdminSessionCommands } from "@backend/identity/session-management/admin";
import { createAuditRepository } from "@backend/platform/db/audit";
import {
  oidcClientSessionIssuers as bindings,
  clientSessions,
  oidcBackchannelLogoutDeliveries as deliveries,
  userSessions,
  users,
} from "@backend/platform/db/schema/public";
import { testSsoPeppers } from "@backend/platform/db/testing/seed";
import { createAuditLogWriter } from "@backend/platform/runtime/audit";
import { createOidcSigningKeys } from "@backend/platform/runtime/oidc-signing";
import { createAdminApiCommands } from "@backend/surfaces/admin/bootstrap";
import { UserStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";
import { and, eq, sql } from "drizzle-orm";
import { createTestSourceCommandDependencies } from "../../admin/support/admin-harness";
import { startWorker } from "../../worker/support/worker-composition.fixture";
import { ssoSigningKeyJson } from "../support/sso-testkit";
import { createBrowserRequest, createOidcRpFixture } from "./oidc-rp.fixture";

const redisHarness = createExclusiveRedisTestHarness();
const redirectUri = "https://rp.example/callback";
const verifier = "v".repeat(43);
const challenge = createHash("sha256").update(verifier).digest("base64url");
let fixture: Awaited<ReturnType<typeof createOidcRpFixture>>;
let rp: ReturnType<typeof Bun.serve>;
const requests: { method: string; path: string; headers: Headers; body: string }[] = [];
const statuses: number[] = [];
beforeAll(async () => {
  fixture = await createOidcRpFixture(redisHarness, redirectUri);
  rp = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push({
        method: request.method,
        path: new URL(request.url).pathname,
        headers: request.headers,
        body: await request.text(),
      });
      return new Response(null, { status: statuses.shift() ?? 200, headers: { Location: "/redirected" } });
    },
  });
}, 45000);
beforeEach(async () => {
  requests.length = 0;
  statuses.length = 0;
  await fixture.db.delete(deliveries);
});
afterAll(async () => {
  await rp?.stop(true);
  await redisHarness.reset();
});

function dispatcher(options: Partial<Parameters<typeof createBackchannelLogoutDispatcher>[0]> = {}) {
  const { db } = fixture;
  return createBackchannelLogoutDispatcher({
    db,
    sql: db.$client,
    signer: createOidcSigningKeys(ssoSigningKeyJson()),
    allowLoopback: true,
    ...options,
  });
}

async function login(legacy?: { requiresSid: boolean }) {
  const { db, origins } = fixture;
  const identity = await fixture.createIdentity({
    refreshToken: { enabled: true, ttlSeconds: 3600, accessTokenTtlSeconds: 120 },
    backchannelLogoutUri: new URL("/backchannel", rp.url).href,
    backchannelLogoutSessionRequired: legacy?.requiresSid ?? true,
  });
  const browser = createBrowserRequest();
  const { publicClientId: clientId, userId } = identity;
  const issuer = `${origins.internal}/oidc`;
  const loginResponse = await browser.request(`${origins.internal}/__fixture/login`, {
    method: "POST",
    headers: { "X-Fixture-Login-Key": identity.fixtureLoginKey },
  });
  expect(loginResponse.status).toBe(200);
  if (legacy !== undefined) await db.update(userSessions).set({ sidSeed: null }).where(eq(userSessions.userId, userId));
  const authParams = {
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid",
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce: "login-nonce",
  };
  async function tokens(endpoint: string, params: Record<string, string>) {
    const response = await fetch(`${endpoint}/token`, {
      method: "POST",
      body: new URLSearchParams({ client_id: clientId, ...params }),
    });
    expect(response.status).toBe(200);
    const pair = await response.json();
    const claims = JSON.parse(Buffer.from(pair.id_token.split(".")[1], "base64url").toString());
    expect(claims).toMatchObject({ iss: endpoint, aud: clientId, sub: identity.subjectIdentifier });
    if (legacy === undefined) expect(claims.sid).toMatch(/^sid_/u);
    else expect(claims).not.toHaveProperty("sid");
    return {
      issuer: endpoint,
      clientId,
      subject: identity.subjectIdentifier,
      sid: claims.sid,
      idToken: pair.id_token,
      refresh: pair.refresh_token,
    };
  }
  async function authorize(endpoint: string) {
    const response = await browser.request(`${endpoint}/auth?${new URLSearchParams(authParams)}`);
    expect(response.status).toBe(303);
    const code = new URL(response.headers.get("location") ?? "").searchParams.get("code");
    if (!code) throw new Error("Missing code");
    return tokens(endpoint, {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
  }
  const issued = await authorize(issuer);
  const [session] = await db.select().from(clientSessions).where(eq(clientSessions.clientCode, clientId));
  if (!session) throw new Error("Missing session");
  const end = async (hint = issued.idToken) =>
    browser.request(`${issuer}/session/end?${new URLSearchParams({ id_token_hint: hint })}`);
  return {
    identity,
    browser,
    authParams,
    authorize,
    issued,
    session,
    end,
    refresh: () => tokens(issuer, { grant_type: "refresh_token", refresh_token: issued.refresh }),
  };
}

type Login = Awaited<ReturnType<typeof login>>;
async function verifyDelivery(expected: Login["issued"], index = 0) {
  const request = requests[index];
  if (!request) throw new Error("Missing back-channel request");
  expect(request.method).toBe("POST");
  expect(request.path).toBe("/backchannel");
  expect(request.headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
  expect(request.headers.get("Cache-Control")).toBe("no-store");
  const token = new URLSearchParams(request.body).get("logout_token");
  if (!token) throw new Error("Missing logout token");
  expect(request.body).toBe(`logout_token=${encodeURIComponent(token)}`);
  const [header = "", payload = "", signature = ""] = token.split(".");
  const meta = JSON.parse(Buffer.from(header, "base64url").toString());
  expect(meta).toMatchObject({ typ: "logout+jwt", alg: "RS256" });
  const jwks = await (await fetch(`${expected.issuer}/jwks`)).json();
  const key = jwks.keys.find((jwk: { kid: string }) => jwk.kid === meta.kid);
  expect(
    verify(
      "RSA-SHA256",
      Buffer.from(`${header}.${payload}`),
      createPublicKey({ key, format: "jwk" }),
      Buffer.from(signature, "base64url"),
    ),
  ).toBe(true);
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  expect(claims).toEqual({
    iss: expected.issuer,
    aud: expected.clientId,
    sub: expected.subject,
    ...(expected.sid ? { sid: expected.sid } : {}),
    iat: expect.any(Number),
    jti: expect.stringMatching(/^[0-9a-f-]{36}$/u),
    events: { "http://schemas.openid.net/event/backchannel-logout": {} },
  });
  expect(Math.abs(claims.iat - Date.now() / 1000)).toBeLessThan(30);
  expect(claims).not.toHaveProperty("nonce");
  return token;
}
async function assertDelivered(f: Login, reason: string) {
  expect(await dispatcher().processBatchOnce()).toBe(1);
  expect(requests).toHaveLength(1);
  expect(await fixture.db.select().from(deliveries)).toMatchObject([
    {
      triggerReason: reason,
      status: "delivered",
      attempts: 1,
      lastHttpStatus: 200,
      lastError: null,
      processingToken: null,
      processingStartedAt: null,
      deliveredAt: expect.any(String),
    },
  ]);
  return verifyDelivery(f.issued);
}

test("discovery, RP logout and cross-JWT rejection using live JWKS", async () => {
  const f = await login();
  const metadata = await (await fetch(`${f.issued.issuer}/.well-known/openid-configuration`)).json();
  expect(metadata).toMatchObject({ backchannel_logout_supported: true, backchannel_logout_session_supported: true });
  expect((await f.end()).status).toBe(303);
  const jwt = await assertDelivered(f, "oidc_logout");
  expect((await f.end(jwt)).status).toBe(400);
  const auth = await f.browser.request(
    `${f.issued.issuer}/auth?${new URLSearchParams({ ...f.authParams, id_token_hint: jwt })}`,
  );
  expect(auth.status).toBe(303);
  expect(new URL(auth.headers.get("location") ?? "").searchParams.get("error")).toBe("invalid_request");
});

test("one client slot records both issuers, deduplicates exchanges and restores a missing binding on refresh", async () => {
  const f = await login();
  const peer = await f.authorize(`${fixture.origins.external}/oidc`);
  expect(peer.sid).not.toBe(f.issued.sid);
  expect((await f.authorize(peer.issuer)).sid).toBe(peer.sid);
  const { db } = fixture;
  await db
    .delete(bindings)
    .where(and(eq(bindings.clientSessionId, f.session.id), eq(bindings.issuer, f.issued.issuer)));
  expect((await f.refresh()).sid).toBe(f.issued.sid);
  expect(await db.select().from(bindings).where(eq(bindings.clientSessionId, f.session.id))).toHaveLength(2);
  expect((await f.end()).status).toBe(303);
  expect(await dispatcher().processBatchOnce()).toBe(2);
  expect(requests).toHaveLength(2);
  const rows = await db.select().from(deliveries);
  expect(rows.map((row) => row.issuer).sort()).toEqual([peer.issuer, f.issued.issuer].sort());
  for (const expected of [peer, f.issued]) {
    const index = requests.findIndex(
      ({ body }) => JSON.parse(Buffer.from(body.split(".")[1] ?? "", "base64url").toString()).iss === expected.issuer,
    );
    await verifyDelivery(expected, index);
  }
});
test("custom SSO logout revokes the shared root", async () => {
  const f = await login();
  const response = await f.browser.request(`${fixture.origins.internal}/sso/logout`);
  expect(response.status).toBe(302);
  await assertDelivered(f, "custom_sso_logout");
});
test("switching accounts notifies the old RP", async () => {
  const f = await login();
  const other = await fixture.createIdentity();
  await f.browser.request(`${fixture.origins.internal}/__fixture/login`, {
    method: "POST",
    headers: { "X-Fixture-Login-Key": other.fixtureLoginKey },
  });
  await assertDelivered(f, "account_switch");
});

function sourceCommands() {
  return createTestSourceCommandDependencies({
    sourceDb: fixture.db,
    clock: { nowDate: () => new Date() },
    enqueueRebuildJobs: async () => ({ enqueued: 0, jobIds: [] }),
  });
}

test.each(["session", "clientSession", "user"] as const)("admin force logout by %s", async (type) => {
  const f = await login();
  const { session } = f;
  const target =
    type === "user"
      ? { type, userId: session.userId }
      : type === "session"
        ? { type, principalSessionId: session.userSessionId }
        : { type, clientSessionId: session.id };
  const actor = {
    actorUserId: session.userId,
    principalSessionId: type === "user" ? session.userSessionId : randomUUID(),
  };
  const admin = createAdminSessionCommands(sourceCommands());
  const result = await admin.revokeSessions({ target }, actor, { actorType: "admin", ...actor });
  expect(result.result.sessions).toMatchObject({
    clientSessionsTerminated: 1,
    userSessionsTerminated: type === "session" ? 1 : 0,
    excluded: type === "user" ? 1 : 0,
  });
  await assertDelivered(f, "admin_revoke");
});

test.each([
  ["disable", "user_disabled"],
  ["resign", "user_disabled"],
  ["delete", "user_deleted"],
  ["password", "password_reset"],
] as const)("admin %s commits the user change and RP notification", async (command, reason) => {
  const f = await login();
  const source = sourceCommands();
  const userRepository = createUserFacts(fixture.db);
  const user = createAdminUserCommands({
    ...source,
    userRepository,
    passwordHasher: { hashPassword: async (password) => `hash:${password}` },
    random: { uuid: randomUUID, password: async () => "NewPassword123" },
    revokeAllUserSessions,
    revokeOtherSessions: async (tx, userId, current) => {
      await revokeUserSessionsExcept(tx, userId, current, "password_reset", { revokeExcludedChildren: true });
    },
  });
  const { username } = f.identity;
  const audit = { actorType: "admin" as const, actorUserId: f.identity.userId + 1000 };
  if (command === "disable") await user.updateUserStatus(username, UserStatus.Disable, audit);
  if (command === "delete") await user.deleteUser(username, audit);
  if (command === "password") await user.resetPasswordByUsername(username, audit);
  if (command === "resign")
    await createAdminApiCommands({ source, userReader: userRepository }).employment.resignUser.execute(
      { username },
      { auditContext: audit },
    );
  await assertDelivered(f, reason);
});

test("public SMS recovery commits password and session revocation together", async () => {
  const f = await login();
  const { db, redis } = fixture;
  const { username, userId, mobile } = f.identity;
  await db
    .update(users)
    .set({ mobile: mobile.slice(3) })
    .where(eq(users.id, userId));
  let code = "";
  const readSmsPolicy = async () => ({
    ttlSeconds: 300,
    cooldownSeconds: 60,
    maxAttempts: 3,
    hourlyLimit: 10,
    dailyLimit: 20,
  });
  const smsChallenge = createSmsChallengeService({
    redis,
    readPolicy: readSmsPolicy,
    config: { activeKeyVersion: "v1", peppersByVersion: new Map([["v1", Buffer.alloc(32, 1)]]), maxConcurrentSends: 1 },
    sender: {
      async sendVerificationMessage(_phone, message) {
        code = /验证码：(\d+)/u.exec(message)?.[1] ?? "";
        return true;
      },
    },
  });
  const credentials = createPublicCredentialOperations({
    uow: sourceCommands().uow,
    redis,
    revokeAllUserSessions,
    users: createAuthUserFacts(db),
    auditLogWriter: createAuditLogWriter({ sourceApp: "auth-api", auditRepository: createAuditRepository(db) }),
    smsChallenge,
    readSmsPolicy,
    hashUserPassword: async (password) => `hash:${password}`,
    getPublishedMobileByUsername: async () => null,
    checkLoginSmsSource: async () => {},
    humanVerification: {
      verifyMaskedMobileLookup: async () => {},
      verifySmsSend: async () => {},
      verifyPasswordReset: async () => {},
    },
    logger: { warn: () => {} },
  });
  await credentials.sendSms({ usage: "password_reset", username });
  expect(code).toMatch(/^\d{6}$/u);
  await credentials.resetPassword({ username, code, newPassword: "NewPassword123" });
  await assertDelivered(f, "password_reset");
});

test("client offboarding preserves the registered logout destination", async () => {
  const f = await login();
  const admin = createClientAdmin({
    clientRepository: createClientRepository(fixture.db),
    uow: sourceCommands().uow,
    clientSsoSecretPeppers: testSsoPeppers,
    clientCache: {
      invalidateClient: async () => {},
      invalidateUpdatedClient: async () => {},
      invalidateRuntimeSnapshot: async () => {},
    },
    revokeClientSessionsByClientCode,
  });
  await admin.deleteClient(f.issued.clientId);
  await assertDelivered(f, "client_deleted");
});

test.each([true, false])("legacy session without a seed respects session_required=%s", async (required) => {
  const f = await login({ requiresSid: required });
  const confirmation = await f.end();
  expect(confirmation.status).toBe(200);
  const xsrf = /name="xsrf" value="([^"]+)"/u.exec(await confirmation.text())?.[1];
  if (!xsrf) throw new Error("Missing logout confirmation");
  expect(
    (
      await f.browser.request(`${f.issued.issuer}/session/end/confirm`, {
        method: "POST",
        body: new URLSearchParams({ xsrf, logout: "yes" }),
      })
    ).status,
  ).toBe(303);
  if (required) expect(await fixture.db.$count(deliveries)).toBe(0);
  else await assertDelivered(f, "oidc_logout");
});

test.each([503, 400, 302])("HTTP %i outcome, retry eligibility and redirect safety", async (status) => {
  const f = await login();
  await f.end();
  statuses.push(status, 204);
  const worker = dispatcher();
  expect(await worker.processBatchOnce()).toBe(1);
  expect(requests).toHaveLength(1);
  const jwt = await verifyDelivery(f.issued);
  const { db } = fixture;
  expect(await db.select().from(deliveries)).toMatchObject([
    {
      status: status === 400 ? "failed" : "pending",
      attempts: 1,
      lastHttpStatus: status,
      lastError: `http_${status}`,
      processingToken: null,
      processingStartedAt: null,
    },
  ]);
  expect(await worker.processBatchOnce()).toBe(0);
  await db.update(deliveries).set({ nextAttemptAt: sql`now()`, maxAttempts: 2 });
  if (status === 400) {
    expect(await worker.processBatchOnce()).toBe(0);
    return;
  }
  if (status === 302) statuses[0] = 302;
  expect(await worker.processBatchOnce()).toBe(1);
  expect(requests).toHaveLength(2);
  expect(await verifyDelivery(f.issued, 1)).not.toBe(jwt);
  expect(await db.select().from(deliveries)).toMatchObject([
    { status: status === 302 ? "failed" : "delivered", attempts: 2, lastHttpStatus: status === 302 ? 302 : 204 },
  ]);
});

test("a destination rejected by policy is permanently failed without contacting the RP", async () => {
  const f = await login();
  await f.end();
  await dispatcher({ allowLoopback: false }).processBatchOnce();
  expect(requests).toHaveLength(0);
  expect(await fixture.db.select().from(deliveries)).toMatchObject([
    { status: "failed", attempts: 1, lastHttpStatus: null, lastError: "destination_rejected" },
  ]);
});

test("an expired lease can be reclaimed and the stale result cannot overwrite it", async () => {
  const f = await login();
  await f.end();
  const { db } = fixture;
  const started = Promise.withResolvers<void>();
  const staleResponse = Promise.withResolvers<number>();
  const stale = dispatcher({
    transport: async () => {
      started.resolve();
      return staleResponse.promise;
    },
  });
  const inFlight = stale.processBatchOnce();
  try {
    await started.promise;
    expect(await dispatcher().processBatchOnce()).toBe(0);
    await db.update(deliveries).set({ processingStartedAt: sql`now() - interval '1 hour'` });
    expect(await dispatcher().processBatchOnce()).toBe(1);
  } finally {
    staleResponse.resolve(400);
    await inFlight;
  }
  expect(await db.select().from(deliveries)).toMatchObject([
    { status: "delivered", attempts: 2, lastHttpStatus: 200, lastError: null, processingToken: null },
  ]);
  await verifyDelivery(f.issued);
});
test("expired final lease fails and cleanup retains only nonterminal work past seven days", async () => {
  const f = await login();
  await f.end();
  const { db } = fixture;
  await db.update(deliveries).set({ createdAt: sql`now()-interval '8 days'` });
  expect((await cleanupExpiredSessionStorage(db)).deleted.oidc_backchannel_logout_delivery).toBe(0);
  await db.update(deliveries).set({
    status: "processing",
    attempts: 6,
    processingToken: randomUUID(),
    processingStartedAt: sql`now() - interval '1 hour'`,
  });
  expect(await dispatcher().processBatchOnce()).toBe(0);
  expect(await db.select().from(deliveries)).toMatchObject([
    { status: "failed", lastError: "lease_expired", processingToken: null, processingStartedAt: null },
  ]);
  expect((await cleanupExpiredSessionStorage(db)).deleted.oidc_backchannel_logout_delivery).toBe(1);
});

test("rollback leaves a live root, commit wakes LISTEN and stop waits for delivery", async () => {
  const f = await login();
  const { db } = fixture;
  const rollback = new Error("abort");
  expect(
    await captureRejection(
      db.transaction(async (tx) => {
        await revokeAllUserSessions(tx, f.identity.userId, "user_disabled");
        expect(await tx.$count(deliveries)).toBe(1);
        throw rollback;
      }),
    ),
  ).toBe(rollback);
  expect(await db.$count(deliveries)).toBe(0);
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<number>();
  const worker = dispatcher({
    pollIntervalMs: 60000,
    transport: async () => {
      started.resolve();
      return done.promise;
    },
  });
  await worker.start();
  try {
    await f.end();
    await Promise.race([
      started.promise,
      Bun.sleep(2000).then(() => {
        throw new Error("Missing LISTEN wakeup");
      }),
    ]);
  } finally {
    const stop = worker.stop();
    done.resolve(204);
    await stop;
  }
  expect(await db.select().from(deliveries)).toMatchObject([{ status: "delivered", attempts: 1, lastHttpStatus: 204 }]);
});

test("polling drains missed notifications and reconnects after the first LISTEN fails", async () => {
  const f = await login();
  let attempts = 0;
  const sent = Promise.withResolvers<void>();
  const reconnected = Promise.withResolvers<void>();
  const worker = dispatcher({
    sql: {
      async listen(channel) {
        if (++attempts === 1) throw new Error("listener unavailable");
        const subscription = await fixture.db.$client.listen(channel, () => {});
        reconnected.resolve();
        return subscription;
      },
    },
    pollIntervalMs: 25,
    transport: async () => {
      sent.resolve();
      return 204;
    },
  });
  await worker.start();
  try {
    await reconnected.promise;
    await f.end();
    await sent.promise;
  } finally {
    await worker.stop();
  }
  expect(attempts).toBeGreaterThanOrEqual(2);
  expect(await fixture.db.select().from(deliveries)).toMatchObject([{ status: "delivered", attempts: 1 }]);
});

test("standalone worker signs against the live SSO key and shuts down after delivery", async () => {
  const f = await login();
  const worker = await startWorker({
    IAM_WORKER_DATABASE_URL: fixture.databaseUrl,
    IAM_WORKER_REDIS_URL: redisHarness.url,
    IAM_WORKER_OIDC_CURRENT_JWK_JSON: ssoSigningKeyJson().currentJwkJson,
    IAM_WORKER_ENABLED_MODULES: "oidc-backchannel-logout",
    IAM_WORKER_BACKCHANNEL_LOGOUT_ALLOW_LOOPBACK: "true",
    IAM_WORKER_BACKCHANNEL_LOGOUT_POLL_INTERVAL_MS: "60000",
  });
  try {
    await f.end();
    const deadline = Date.now() + 3000;
    while (!requests.length && Date.now() < deadline) await Bun.sleep(10);
  } finally {
    await worker.stop();
  }
  expect(requests).toHaveLength(1);
  expect(await fixture.db.select().from(deliveries)).toMatchObject([{ status: "delivered", attempts: 1 }]);
  await verifyDelivery(f.issued);
});
