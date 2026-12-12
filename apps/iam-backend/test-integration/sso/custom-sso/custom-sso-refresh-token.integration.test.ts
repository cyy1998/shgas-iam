import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { publishUserDocument } from "@backend/documents/core/testing";
import { createSubjectFactsReader, createSubjectFactsRedisCache } from "@backend/documents/core/user/subject-facts";
import { createClientSecretAuthenticator, createClientSnapshotRuntime } from "@backend/identity/client-snapshot";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessStore,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { clients, users } from "@backend/platform/db/schema/public";
import { seedClient, seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { createRouter } from "@backend/platform/http/core/create-router";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { createLogger } from "@backend/platform/runtime/logger";
import { hashFixedWindowKeyParts } from "@backend/platform/runtime/redis/fixed-window-counter";
import {
  CustomSsoExchangeFailure,
  type CustomSsoExchangeResult,
  CustomSsoRefreshFailure,
  type CustomSsoRefreshResult,
  createCustomSsoOperations,
} from "@backend/protocols/custom-sso/sso";
import { SsoTokenRefreshResultSchema, SsoTokenResultSchema } from "@backend/surfaces/sso/routes/sso/sso.schema";
import { registerTokenRefreshRoute } from "@backend/surfaces/sso/routes/sso/token-refresh.handler";
import { AuthErrorCode } from "@iam/contracts-auth";
import { ClientSsoProtocol, ClientStatus, SubjectClaim, UserStatus } from "@iam/contracts-core";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
import { businessFixture, expireRedisKey, useSsoRedis } from "../support/sso-testkit";

const redisHarness = useSsoRedis();
const getDatabase = useDrizzlePostgresTestHarness();
const client = "app";
const secret = "business-secret";
const peer = "192.0.2.12";
const redirectUri = "https://app.example/callback";
const state = "opaque state + 中文";

async function fixture({
  enabled = true,
  graceWindowMs,
  clientSessionTtlSeconds,
}: {
  enabled?: boolean;
  graceWindowMs?: number;
  clientSessionTtlSeconds?: number;
} = {}) {
  const resources = createTestResourceCleanupStack();
  const close = redisHarness().registerStopExecutor(resources.close);
  try {
    const { db } = getDatabase();
    const scope = await redisHarness().openScope("custom-sso-refresh", ["snapshots", "access", "facts"]);
    resources.registerCleanup(scope.close);
    const snapshots = createClientSnapshotRuntime({ db, redis: scope.clients.snapshots });
    const store = createSubjectAccessStore({ db, redis: scope.clients.access });
    const subjectFacts = createSubjectFactsReader({ db, cache: createSubjectFactsRedisCache(scope.clients.facts) });
    const credentials = createClientSecretAuthenticator(snapshots.credential);
    const subjectIdentifier = randomUUID();
    const user = await seedUser(db, { id: 1, subjectIdentifier, username: "refresh-test", name: "刷新测试" });
    await publishUserDocument(db, user.id);
    await seedClient(db, {
      clientCode: client,
      ssoEnabled: true,
      ssoSecret: secret,
      ssoCredentialId: randomUUID(),
      ssoSecretUpdatedAt: new Date().toISOString(),
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackEndpoints: [redirectUri],
        validRedirectUrls: [redirectUri],
        subjectClaims: [SubjectClaim.SubjectIdentifier],
        refreshToken: { enabled, accessTokenTtlSeconds: 7, ttlSeconds: 120 },
      },
    });
    const f = await businessFixture(redisHarness(), {
      clients: snapshots.client,
      credentials,
      store,
      subjectFacts,
      subjectIdentifier,
    });
    resources.registerCleanup(f.close);

    const kernel =
      clientSessionTtlSeconds === undefined
        ? f.kernel
        : createSessionKernel<SubjectAccessOperation>({
            namespace: f.scope.namespace,
            redis: f.scope.redis,
            assertOperationActive: requireSubjectAccessOperation,
            readSessionTtls: async () => ({ userSessionTtlSeconds: 120, clientSessionTtlSeconds }),
          });
    const custom =
      graceWindowMs === undefined && kernel === f.kernel
        ? f.customAccess
        : createCustomSsoOperations({
            kernel,
            clients: snapshots.client,
            credentials,
            projection: {
              async resolve() {
                throw new Error("Refresh must not project subject facts");
              },
            },
            namespace: f.codes.namespace,
            redis: f.codes.redis,
            tokenTtlSeconds: 45,
            refreshTokenGraceWindowMs: graceWindowMs,
          });
    const app = createRouter();
    app.onError(createErrorHandler(createLogger({ nodeEnv: "test", logLevel: "silent" })));
    if (custom !== f.customAccess) {
      const refreshRouter = createRouter();
      registerTokenRefreshRoute(refreshRouter, {
        custom,
        operations: f.operations,
        retryAfterSeconds: 3,
        trustProxy: true,
      });
      app.route("/sso", refreshRouter);
    }
    app.route("/sso", f.router);
    app.route("/api/iam/sso", f.router);

    function post(
      path: string,
      body: BodyInit,
      clientSecret = secret,
      contentType = "application/x-www-form-urlencoded",
      authorization: string | null = `Basic ${Buffer.from(`${client}:${clientSecret}`).toString("base64")}`,
    ) {
      return app.request(path, {
        method: "POST",
        headers: {
          ...(authorization === null ? {} : { Authorization: authorization }),
          "X-Forwarded-For": peer,
          "Content-Type": contentType,
        },
        body,
      });
    }
    async function authorize() {
      const response = await app.request(
        `/sso/authorize?${new URLSearchParams({ client, redirectUrl: redirectUri, state })}`,
        {
          headers: { Cookie: `global_session=${f.root}` },
        },
      );
      expect(response.status).toBe(302);
      const location = response.headers.get("Location");
      if (!location) throw new Error("Missing Custom SSO callback Location");
      const callback = new URL(location);
      const code = callback.searchParams.get("code");
      if (!code) throw new Error("Custom SSO callback did not include a code");
      return code;
    }
    const exchange = (code: string, clientSecret?: string) =>
      post("/sso/token", new URLSearchParams({ code, redirect_uri: redirectUri }), clientSecret);
    const refresh = (refreshToken: string, clientSecret?: string) =>
      post("/sso/token/refresh", new URLSearchParams({ refresh_token: refreshToken }), clientSecret);
    async function issue() {
      const code = await authorize();
      const response = await exchange(code);
      expect(response.status).toBe(200);
      const { data } = await response.json();
      const { refreshToken, refreshTtl, ...access } = SsoTokenResultSchema.parse(data);
      if (!refreshToken || refreshTtl === undefined) throw new Error("Missing Refresh Token");
      return { ...access, refreshToken, refreshTtl, code };
    }
    const use = (sid: string, endpoint: "user-info" | "authz" = "user-info") =>
      app.request(`/api/iam/sso/${endpoint}`, {
        headers: { Authorization: sid, Client: client, "X-Forwarded-Uri": "/home" },
      });
    async function setClientStatus(status: ClientStatus) {
      await db.update(clients).set({ status }).where(eq(clients.clientCode, client));
      await snapshots.invalidateClient(client);
    }
    async function revokeClientSession(code: string) {
      const target = await f.target(code);
      const result = await f.operations.run(async (operation) => {
        const sessions = f.kernel.forOperation(operation);
        const observed = await sessions.observeClientSessionForRevocation({
          clientSessionId: target.id,
          userSessionId: target.userSessionId,
          clientId: client,
        });
        if (observed.status !== "resolved") throw new Error("ClientSession disappeared");
        return await sessions.revokeObservedClientSession(observed.value);
      });
      expect(result.status).toBe("terminated");
    }
    async function setUserAccess(updates: { status?: UserStatus; accessVersion?: number }) {
      await db.update(users).set(updates).where(eq(users.id, user.id));
      await store.invalidate(subjectIdentifier);
    }
    function expireGrace(refreshToken: string) {
      const digest = createHash("sha256").update(refreshToken).digest("hex");
      return expireRedisKey(f.scope.redis, `${f.codes.namespace}:custom-sso:v1:rgrace:${digest}`, 5_000);
    }
    function expireRateLimit() {
      const identity = hashFixedWindowKeyParts(client, peer);
      return expireRedisKey(f.scope.redis, `${f.codes.namespace}:custom-sso:client-auth-failures:${identity}`, 60_000);
    }
    return {
      ...f,
      app,
      close,
      custom,
      post,
      authorize,
      exchange,
      refresh,
      issue,
      use,
      setClientStatus,
      revokeClientSession,
      setUserAccess,
      expireGrace,
      expireRateLimit,
    };
  } catch (error) {
    return await resources.cleanupAfterFailure(error);
  }
}

async function rotated(response: Response) {
  expect(response.status).toBe(200);
  const { data } = await response.json();
  return SsoTokenRefreshResultSchema.parse(data);
}

test("a refresh-disabled client receives the legacy token response and cannot refresh", async () => {
  const f = await fixture({ enabled: false });
  try {
    const code = await f.authorize();
    const response = await f.exchange(code);
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data).toEqual({
      sid: expect.stringMatching(/^cs_/u),
      ttl: 45,
      subject: { version: 5, subjectIdentifier: f.subjectIdentifier },
      state,
    });
    const rejected = await f.refresh(`cr_${"r".repeat(43)}`);
    expect(rejected.status).toBe(400);
    expect(rejected.headers.get("X-IAM-Refresh-Outcome")).toBe("not_attempted");
  } finally {
    await f.close();
  }
});

test("rotation preserves the callback contract, renews the ClientSession up to the UserSession, and delivers an online SID", async () => {
  const f = await fixture({ clientSessionTtlSeconds: 180 });
  try {
    const initial = await f.issue();
    expect(initial).toMatchObject({ sid: expect.stringMatching(/^cs_[\w-]+$/u), ttl: 7, state });
    expect(initial.refreshToken).toMatch(/^cr_[\w-]{43}$/u);
    expect(initial.refreshTtl).toBeGreaterThan(initial.ttl);
    expect(initial.refreshTtl).toBeLessThanOrEqual(60);
    const target = await f.target(initial.code);
    const before = await f.scope.inspect(target);
    const root = await f.operations.run((operation) => f.kernel.forOperation(operation).resolveUserSession(f.root));
    if (root.status !== "resolved") throw new Error("UserSession disappeared");

    const next = await rotated(await f.refresh(initial.refreshToken));
    expect(next.sid).not.toBe(initial.sid);
    expect(next.refreshToken).not.toBe(initial.refreshToken);
    expect(next.ttl).toBe(7);
    const after = await f.scope.inspect(target);
    expect(after.expiresAt).toBeGreaterThan(before.expiresAt);
    expect(after.expiresAt).toBe(root.value.userSession.expiresAt);
    expect(after.relatedExpiresAt).toBe(after.expiresAt);
    expect((await f.use(next.sid)).status).toBe(200);
    const authorized = await f.use(next.sid, "authz");
    expect(authorized.status).toBe(200);
    expect(authorized.headers.get("X-User-Info")).toBeTruthy();
  } finally {
    await f.close();
  }
});

test("ten concurrent refreshes converge to the same successor and it remains usable", async () => {
  const f = await fixture();
  try {
    const initial = await f.issue();
    const responses = await Promise.all(Array.from({ length: 10 }, () => f.refresh(initial.refreshToken)));
    const payloads = await Promise.all(responses.map(rotated));
    const [next] = payloads;
    if (!next) throw new Error("Missing rotation results");
    expect(payloads).toEqual(Array.from({ length: 10 }, () => next));
    const subsequent = await rotated(await f.refresh(next.refreshToken));
    expect(subsequent.refreshToken).not.toBe(next.refreshToken);
    expect((await f.use(subsequent.sid)).status).toBe(200);
  } finally {
    await f.close();
  }
});

test.each(["zero grace", "evicted by next token", "grace expired"] as const)(
  "replay revokes the Refresh Token family and all tracked SIDs after %s",
  async (mode) => {
    const f = await fixture({ graceWindowMs: mode === "zero grace" ? 0 : undefined });
    try {
      const initial = await f.issue();
      const second = await rotated(await f.refresh(initial.refreshToken));
      const current = mode === "evicted by next token" ? await rotated(await f.refresh(second.refreshToken)) : second;
      if (mode === "grace expired") await f.expireGrace(initial.refreshToken);
      const sids = new Set([initial.sid, second.sid, current.sid]);
      for (const sid of sids) expect((await f.use(sid)).status).toBe(200);

      const replayed = await f.refresh(initial.refreshToken);
      expect(replayed.status).toBe(401);
      expect(replayed.headers.get("X-IAM-Refresh-Outcome")).toBe("consumed");
      expect(replayed.headers.get("X-IAM-Token-Compensation")).toBe("revoked");
      for (const sid of sids) expect((await f.use(sid)).status).toBe(401);
      expect((await f.refresh(current.refreshToken)).status).toBe(401);
    } finally {
      await f.close();
    }
  },
);

test.each([false, true])(
  "code replay revokes the initial SID and refresh family with rotation=%s",
  async (rotateBeforeReplay) => {
    const f = await fixture();
    try {
      const initial = await f.issue();
      const current = rotateBeforeReplay ? await rotated(await f.refresh(initial.refreshToken)) : initial;
      expect((await f.use(initial.sid)).status).toBe(200);
      expect((await f.use(current.sid)).status).toBe(200);
      const replayed = await f.exchange(initial.code);
      expect(replayed.status).toBe(400);
      expect(replayed.headers.get("X-IAM-Token-Compensation")).toBe("removed");
      expect((await f.use(initial.sid)).status).toBe(401);
      expect((await f.use(current.sid)).status).toBe(401);
      expect((await f.refresh(current.refreshToken)).status).toBe(401);
    } finally {
      await f.close();
    }
  },
);

test("both token endpoints use the same Basic, rate-limit and Client configuration failure responses", async () => {
  const f = await fixture();
  try {
    const initial = await f.issue();
    const code = await f.authorize();
    const form = "application/x-www-form-urlencoded";
    const exchangeForm = new URLSearchParams({ code, redirect_uri: redirectUri });
    const refreshForm = new URLSearchParams({ refresh_token: initial.refreshToken });

    async function failure(response: Response, outcomeHeader: string) {
      expect(response.headers.get(outcomeHeader)).toBe("not_attempted");
      expect(response.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
      expect(response.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
      const { code } = await response.json();
      return {
        status: response.status,
        code,
        challenge: response.headers.get("WWW-Authenticate"),
        retryAfter: response.headers.get("Retry-After"),
      };
    }

    async function expectSameFailure(exchange: Response, refresh: Response, expected: Record<string, unknown>) {
      const exchanged = await failure(exchange, "X-IAM-Code-Consumption");
      const refreshed = await failure(refresh, "X-IAM-Refresh-Outcome");
      expect(exchanged).toMatchObject(expected);
      if (exchanged.status === 429) {
        for (const { retryAfter } of [exchanged, refreshed]) {
          expect(Number(retryAfter)).toBeGreaterThan(0);
          expect(Number(retryAfter)).toBeLessThanOrEqual(60);
        }
        expect(Number(refreshed.retryAfter)).toBeLessThanOrEqual(Number(exchanged.retryAfter));
      } else {
        expect(refreshed.retryAfter).toBe(exchanged.retryAfter);
      }
      expect(refreshed).toMatchObject({
        status: exchanged.status,
        code: exchanged.code,
        challenge: exchanged.challenge,
      });
    }

    const invalidAuth = {
      status: 401,
      code: AuthErrorCode.InvalidSsoClient,
      challenge: 'Basic realm="Custom SSO"',
      retryAfter: null,
    };
    for (const authorization of [null, "Basic !!!"]) {
      await expectSameFailure(
        await f.post("/sso/token", exchangeForm, secret, form, authorization),
        await f.post("/sso/token/refresh", refreshForm, secret, form, authorization),
        invalidAuth,
      );
    }

    await f.setClientStatus(ClientStatus.Maintenance);
    await expectSameFailure(await f.exchange(code), await f.refresh(initial.refreshToken), {
      status: 503,
      challenge: null,
      retryAfter: "3",
    });
    await f.setClientStatus(ClientStatus.Disable);
    for (let attempt = 0; attempt < 3; attempt++) {
      await expectSameFailure(await f.exchange(code), await f.refresh(initial.refreshToken), {
        status: 400,
        code: AuthErrorCode.InvalidSsoClient,
        challenge: null,
        retryAfter: null,
      });
    }
    await f.setClientStatus(ClientStatus.Enable);

    for (let attempt = 0; attempt < 2; attempt++) {
      await expectSameFailure(
        await f.exchange(code, "wrong"),
        await f.refresh(initial.refreshToken, "wrong"),
        invalidAuth,
      );
    }
    expect(await failure(await f.exchange(code, "wrong"), "X-IAM-Code-Consumption")).toEqual(invalidAuth);
    await expectSameFailure(await f.exchange(code), await f.refresh(initial.refreshToken), {
      status: 429,
      code: AuthErrorCode.SsoClientAuthRateLimited,
      challenge: null,
    });
    expect(await f.codes.inspectCode(client, code)).not.toBeNull();
    await f.expireRateLimit();
    expect((await f.refresh(initial.refreshToken)).status).toBe(200);
    expect((await f.exchange(code)).status).toBe(200);
  } finally {
    await f.close();
  }
});

test.each(["logout", "client revocation", "disabled user", "access version changed"] as const)(
  "%s prevents both active refresh and grace delivery",
  async (cause) => {
    const f = await fixture();
    try {
      const initial = await f.issue();
      const next = await rotated(await f.refresh(initial.refreshToken));
      expect(await rotated(await f.refresh(initial.refreshToken))).toEqual(next);
      switch (cause) {
        case "logout": {
          const response = await f.app.request("/sso/logout", { headers: { Cookie: `global_session=${f.root}` } });
          expect(response.status).toBe(302);
          break;
        }
        case "client revocation":
          await f.revokeClientSession(initial.code);
          break;
        case "disabled user":
          await f.setUserAccess({ status: UserStatus.Disable });
          break;
        case "access version changed":
          await f.setUserAccess({ accessVersion: 2 });
          break;
      }
      for (const bearer of [initial.refreshToken, next.refreshToken]) {
        const denied = await f.refresh(bearer);
        expect(denied.status).toBe(401);
        expect(denied.headers.get("X-IAM-Refresh-Outcome")).toBe("not_attempted");
        expect(denied.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
      }
    } finally {
      await f.close();
    }
  },
);

test("refresh credentials cannot deliver a subject, authorize a request, or log out the UserSession", async () => {
  const f = await fixture();
  try {
    const initial = await f.issue();
    expect((await f.use(initial.refreshToken)).status).toBe(401);
    expect((await f.use(initial.refreshToken, "authz")).status).toBe(401);
    const response = await f.app.request(`/sso/logout?${new URLSearchParams({ token: initial.refreshToken })}`);
    expect(response.status).toBe(302);
    const root = await f.operations.run((operation) => f.kernel.forOperation(operation).resolveUserSession(f.root));
    expect(root.status).toBe("resolved");
    expect((await f.refresh(initial.sid)).status).toBe(401);
    expect((await f.refresh(initial.refreshToken)).status).toBe(200);
  } finally {
    await f.close();
  }
});

test("strict form validation preserves both the unexchanged code and the active refresh credential", async () => {
  const f = await fixture();
  try {
    const code = await f.authorize();
    const rejected = await f.post("/sso/token", new URLSearchParams({ code, redirect_uri: redirectUri, extra: "1" }));
    expect(rejected.status).toBe(400);
    expect(rejected.headers.get("X-IAM-Code-Consumption")).toBe("not_attempted");
    const accepted = await f.exchange(code);
    expect(accepted.status).toBe(200);
    const { data } = await accepted.json();
    const token = SsoTokenResultSchema.parse(data).refreshToken;
    if (!token) throw new Error("Missing Refresh Token");
    const body = new URLSearchParams({ refresh_token: token });
    for (const [path, payload, media] of [
      ["/sso/token/refresh?extra=1", body, undefined],
      ["/sso/token/refresh", JSON.stringify({ refresh_token: token }), "application/json"],
      ["/sso/token/refresh", `${body}&refresh_token=${token}`, undefined],
      ["/sso/token/refresh", `${body}&extra=1`, undefined],
    ] as const) {
      const response = await f.post(path, payload, secret, media);
      expect(response.status).toBe(400);
      expect(response.headers.get("X-IAM-Refresh-Outcome")).toBe("not_attempted");
    }
    expect((await f.refresh(token)).status).toBe(200);
  } finally {
    await f.close();
  }
});

test("exchange delivery failure compensates both issued credentials", async () => {
  const f = await fixture();
  try {
    const code = await f.authorize();
    const deliveryFailure = new Error("Injected delivery failure");
    let issued: CustomSsoExchangeResult | undefined;
    let failure: unknown;
    try {
      await f.operations.run((operation) =>
        f.customAccess
          .forOperation(operation)
          .exchange({ clientCode: client, clientSecret: secret, clientIp: peer, code, redirectUri }, (result) => {
            issued = result;
            throw deliveryFailure;
          }),
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(CustomSsoExchangeFailure);
    expect(failure).toMatchObject({
      failure: deliveryFailure,
      consumption: "consumed",
      effect: { kind: "token_compensated" },
    });
    if (!issued?.refreshToken) throw new Error("Missing prepared exchange credentials");
    expect((await f.use(issued.sid)).status).toBe(401);
    expect((await f.refresh(issued.refreshToken)).status).toBe(401);
  } finally {
    await f.close();
  }
});

test.each([
  { graceWindowMs: 5_000, revokeUnavailable: false, effect: { kind: "refresh_delivery_retriable" } },
  { graceWindowMs: 0, revokeUnavailable: false, effect: { kind: "family_compensated", status: "revoked" } },
  {
    graceWindowMs: 0,
    revokeUnavailable: true,
    effect: { kind: "client_session_revoked", revocation: { status: "terminated" } },
  },
])("failed rotation delivery follows $effect.kind", async ({ graceWindowMs, revokeUnavailable, effect }) => {
  const f = await fixture({ graceWindowMs });
  try {
    const initial = await f.issue();
    const deliveryFailure = new Error("Injected delivery failure");
    let issued: CustomSsoRefreshResult | undefined;
    let failure: unknown;
    try {
      await f.operations.run((operation) =>
        f.custom
          .forOperation(operation)
          .refresh(
            { clientCode: client, clientSecret: secret, clientIp: peer, refreshToken: initial.refreshToken },
            (result) => {
              issued = result;
              if (revokeUnavailable) f.codes.failNext();
              throw deliveryFailure;
            },
          ),
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(CustomSsoRefreshFailure);
    expect(failure).toMatchObject({ failure: deliveryFailure, outcome: "consumed", effect });
    if (!issued) throw new Error("Missing prepared refresh credentials");

    if (graceWindowMs > 0) {
      expect(await rotated(await f.refresh(initial.refreshToken))).toEqual(issued);
      expect((await f.use(issued.sid)).status).toBe(200);
    } else {
      expect((await f.use(issued.sid)).status).toBe(401);
      expect((await f.refresh(issued.refreshToken)).status).toBe(401);
      const root = await f.operations.run((operation) => f.kernel.forOperation(operation).resolveUserSession(f.root));
      expect(root.status).toBe("resolved");
    }
  } finally {
    await f.close();
  }
});

test("read-only inspect failure reports not_attempted while mutating rotation failure reports unknown", async () => {
  const f = await fixture();
  try {
    const initial = await f.issue();
    f.codes.failAction("refreshInspect");
    const inspectFailed = await f.refresh(initial.refreshToken);
    expect(inspectFailed.status).toBe(503);
    expect(inspectFailed.headers.get("X-IAM-Refresh-Outcome")).toBe("not_attempted");
    expect(inspectFailed.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");

    f.codes.failAction("refreshRotate");
    const rotateFailed = await f.refresh(initial.refreshToken);
    expect(rotateFailed.status).toBe(503);
    expect(rotateFailed.headers.get("X-IAM-Refresh-Outcome")).toBe("unknown");
    expect(rotateFailed.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");

    const retried = await f.refresh(initial.refreshToken);
    expect(retried.status).toBe(200);
  } finally {
    await f.close();
  }
});
