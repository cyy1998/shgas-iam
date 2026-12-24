import { expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { ClientSnapshotReader, ClientSnapshotValue } from "@backend/identity/client-snapshot";
import { digest } from "@backend/identity/session-kernel/postgres";
import { createSubjectAccessSessionStack } from "@backend/identity/subject-access";
import { protocolTransientStates } from "@backend/platform/db/schema/public";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { hashFixedWindowKeyParts } from "@backend/platform/runtime/redis/fixed-window-counter";
import type { AcceptedAuthorization } from "@backend/protocols/custom-sso/protocol/state";
import { createCustomSsoState, randomHandle } from "@backend/protocols/custom-sso/protocol/state";
import {
  CustomSsoClientAuthError,
  CustomSsoClientAuthRateLimitedError,
  CustomSsoExchangeFailure,
  type CustomSsoExchangeResult,
  CustomSsoRefreshFailure,
  type CustomSsoRefreshResult,
  createCustomSsoAuthorization,
  createCustomSsoOperations,
  createSsoRedirectUrlValidator,
  InvalidSsoClientError,
} from "@backend/protocols/custom-sso/sso";
import { createCustomSsoPostgresTestScope } from "@backend/protocols/custom-sso/testing";
import { AuthErrorCode } from "@iam/contracts-auth";
import {
  ClientSsoProtocol,
  ClientStatus,
  CommonErrorCode,
  OidcClientType,
  OidcScope,
  RETRYABLE_SERVICE_UNAVAILABLE,
  SubjectClaim,
} from "@iam/contracts-core";
import { captureRejection, releaseTogether } from "@iam/test-support/assertions";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { waitForCondition } from "@iam/test-support/external-test-resources";

const harness = useExclusiveRedisTestHarness();
const authorization: AcceptedAuthorization = {
  clientCode: "rp",
  callbackEndpoint: "https://rp.example/redeem",
  redirectUrl: "https://rp.example/orders",
  state: "original",
};

const pg = useDrizzlePostgresTestHarness();
function fixture() {
  return { writer: createCustomSsoState(pg().db), reader: createCustomSsoState(pg().db) };
}
test("continuation preserves original parameters, binds the browser, and is consumed once", async () => {
  const { writer, reader } = await fixture();
  const pending = { authorization, authentication: { kind: "reusable" as const } };
  const handle = await writer.saveContinuation(pending, "original-browser", 60);
  const record = await reader.readContinuation(handle, "original-browser");
  if (!record) throw new Error("Missing continuation");
  expect(record.saved).toMatchObject(pending);
  expect(await reader.readContinuation(handle, "other-browser")).toBeNull();
  expect(await reader.consumeContinuation(handle, "other-browser", record.saved)).toBe(false);
  const resumed = await releaseTogether([
    () => writer.consumeContinuation(handle, "original-browser", record.saved),
    () => reader.consumeContinuation(handle, "original-browser", record.saved),
  ]);
  expect(resumed.sort()).toEqual([false, true]);
  expect(await reader.readContinuation(handle, "original-browser")).toBeNull();
});

test("legacy Custom SSO records cannot be reused without an authentication decision", async () => {
  const handle = randomHandle();
  const binding = randomHandle();
  await pg()
    .db.insert(protocolTransientStates)
    .values({
      kind: "custom_sso_cont",
      handleDigest: digest(handle),
      browserDigest: digest(binding),
      expiresAt: new Date(Date.now() + 60_000),
      payload: authorization,
    });
  expect(await fixture().reader.readContinuation(handle, binding)).toBeNull();
});

test("only the first Custom SSO binding survives and an earlier snapshot cannot consume it", async () => {
  const { writer, reader } = fixture();
  const binding = randomHandle();
  const handle = await writer.saveContinuation({ authorization, authentication: { kind: "reusable" } }, binding, 60);
  const pending = await reader.readContinuation(handle, binding);
  if (!pending) throw new Error("Missing pending continuation");
  const ids = [randomUUID(), randomUUID()];
  const attempts = await releaseTogether(ids.map((id) => () => writer.bindSession(handle, binding, pending.saved, id)));
  expect(attempts.filter(Boolean)).toHaveLength(1);
  expect(await reader.consumeContinuation(handle, binding, pending.saved)).toBe(false);
  const bound = await reader.readContinuation(handle, binding);
  if (!bound) throw new Error("Missing bound continuation");
  expect(bound.expiresAt).toBe(pending.expiresAt);
  const userSessionId = ids[attempts.indexOf(true)];
  if (!userSessionId) throw new Error("Missing winning root");
  expect(bound.saved.authentication).toEqual({ kind: "authenticated", userSessionId });
  expect(await writer.bindSession(handle, binding, bound.saved, randomUUID())).toBe(false);
  expect(await reader.consumeContinuation(handle, binding, bound.saved)).toBe(true);
  expect(await writer.bindSession(handle, binding, pending.saved, randomUUID())).toBe(false);
});

test("Custom SSO rechecks expiry after both binding and consumption wait on row locks", async () => {
  const { sql } = pg();
  const { writer } = fixture();
  const binding = randomHandle();
  const pending = { authorization, authentication: { kind: "reusable" as const } };
  const first = await writer.saveContinuation(pending, binding, 1);
  const second = await writer.saveContinuation(pending, binding, 1);
  const original = await writer.readContinuation(first, binding);
  if (!original) throw new Error("Missing pending continuation");
  const { attempts } = await sql.begin(async (tx) => {
    await tx`select handle_digest from protocol_transient_state where kind='custom_sso_cont' for update`;
    const attempts = Promise.all([
      writer.bindSession(first, binding, original.saved, randomUUID()),
      writer.consumeContinuation(second, binding, original.saved),
    ]);
    await waitForCondition(
      async () => {
        const [row] =
          await tx`select count(*)::int as waiting from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid))`;
        return row?.waiting === 2;
      },
      { timeoutMs: 2000, intervalMs: 5, description: "both requests reached PostgreSQL" },
    );
    await tx`select pg_sleep(1.05)`;
    return { attempts };
  });
  expect(await attempts).toEqual([false, false]);
});

const clientCode = authorization.clientCode;
const clientIp = "192.0.2.10";
const clientSecret = "valid-secret";
const refreshToken = `cr_${"r".repeat(43)}`;

async function operationsFixture({ graceWindowMs }: { graceWindowMs?: number } = {}) {
  const redis = harness();
  const { db } = pg();
  const { clients } = await redis.openScope("custom-sso-operations", ["reader"]);
  const codes = await createCustomSsoPostgresTestScope(db, redis.url, redis.registerStopExecutor);
  const { kernel, checkLogin } = createSubjectAccessSessionStack({
    db,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 120, clientSessionTtlSeconds: 60 }),
  });
  const client: ClientSnapshotValue = {
    clientCode,
    clientName: "RP",
    status: ClientStatus.Enable,
    ssoEnabled: true,
    ssoConfig: {
      protocol: ClientSsoProtocol.CustomSso,
      callbackEndpoints: [authorization.callbackEndpoint],
      validRedirectUrls: [authorization.redirectUrl],
      subjectClaims: [SubjectClaim.SubjectIdentifier],
      refreshToken: { enabled: true },
    },
    admissionEnabled: false,
    admissionFilter: null,
  };
  const acquire = mock<ClientSnapshotReader["acquire"]>(async () => ({ kind: "present", value: client }));
  const authenticate = mock(async (code: string, secret: string) =>
    secret === clientSecret ? { clientCode: code } : null,
  );
  const shared = { db, kernel, clients: { acquire }, redis: codes.redis, namespace: codes.namespace };
  const custom = createCustomSsoOperations({
    ...shared,
    credentials: { authenticate },
    subjectFacts: { read: async () => null },
    tokenTtlSeconds: 45,
    clientAuthRateLimit: { limit: 5, windowSeconds: 30 },
    refreshTokenGraceWindowMs: graceWindowMs,
  });
  const identity = { clientCode, clientSecret, clientIp };
  const failureKey = `${codes.namespace}:custom-sso:client-auth-failures:${hashFixedWindowKeyParts(clientCode, clientIp)}`;

  async function authorize() {
    const authorize = createCustomSsoAuthorization({
      ...shared,
      codeTtlSeconds: 30,
      continuationTtlSeconds: 60,
      redirectUrls: createSsoRedirectUrlValidator({ logger: { warn() {} } }),
      admission: {
        async evaluate() {
          throw new Error("Unexpected admission evaluation");
        },
      },
    });
    const { subjectIdentifier } = await seedUser(db);
    const { bearer } = await kernel.run(async (sessions) =>
      sessions.createUserSession({ ...(await checkLogin(subjectIdentifier)), amr: ["pwd"] }),
    );
    const granted = await authorize.authorize({
      clientCode,
      redirectUrl: authorization.redirectUrl,
      globalSessionToken: bearer,
    });
    if (granted.kind !== "granted") throw new Error("Expected authorization");
    return granted.code;
  }

  function exchange(
    secret: string,
    code = "",
    deliver?: (result: CustomSsoExchangeResult) => Promise<CustomSsoExchangeResult>,
  ) {
    return custom.exchange(
      {
        ...identity,
        clientSecret: secret,
        code,
        redirectUri: authorization.redirectUrl,
        invalidParameters: code === "",
      },
      deliver,
    );
  }

  function refresh(secret: string, bearer = "", deliver?: (result: CustomSsoRefreshResult) => CustomSsoRefreshResult) {
    return custom.refresh(
      {
        ...identity,
        clientSecret: secret,
        refreshToken: bearer,
        invalidParameters: bearer === "",
      },
      deliver,
    );
  }

  return {
    authenticate,
    acquire,
    authorize,
    exchange,
    refresh,
    codes,
    client,
    readFailures: () => clients.reader.get(failureKey),
  };
}

test("exchange and refresh share the Redis rate limit ahead of credentials and Client state", async () => {
  const f = await operationsFixture();
  for (let attempt = 0; attempt < 4; attempt++) {
    const failure = await captureRejection(f.exchange("wrong"));
    expect(failure).toBeInstanceOf(CustomSsoClientAuthError);
  }
  expect(await f.readFailures()).toBe("4");
  const failedRefresh = await captureRejection(f.refresh("wrong"));
  expect(failedRefresh).toBeInstanceOf(CustomSsoClientAuthError);
  expect(await f.readFailures()).toBe("5");

  for (const blocked of [
    await captureRejection(f.exchange(clientSecret)),
    await captureRejection(f.refresh(clientSecret)),
  ]) {
    expect(blocked).toBeInstanceOf(CustomSsoClientAuthRateLimitedError);
    expect(blocked).toMatchObject({ code: AuthErrorCode.SsoClientAuthRateLimited });
    if (!(blocked instanceof CustomSsoClientAuthRateLimitedError)) throw new Error("Expected rate limit");
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(30);
  }
  expect(f.authenticate).toHaveBeenCalledTimes(5);
  expect(f.acquire).not.toHaveBeenCalled();
});

test.each(["disabled", "wrong-protocol"] as const)(
  "authenticated %s Client precedes parameter validation and keeps the Redis failure count",
  async (kind) => {
    const f = await operationsFixture();
    expect(await captureRejection(f.exchange("wrong"))).toBeInstanceOf(CustomSsoClientAuthError);
    const value: ClientSnapshotValue =
      kind === "disabled"
        ? { ...f.client, status: ClientStatus.Disable }
        : {
            ...f.client,
            ssoConfig: {
              protocol: ClientSsoProtocol.Oidc,
              clientType: OidcClientType.Public,
              redirectUris: [authorization.redirectUrl],
              postLogoutRedirectUris: [],
              allowedScopes: [OidcScope.OpenId],
            },
          };
    f.acquire.mockResolvedValue({ kind: "present", value });
    for (let attempt = 0; attempt < 3; attempt++) {
      const exchange = await captureRejection(f.exchange(clientSecret));
      const refresh = await captureRejection(f.refresh(clientSecret));
      expect(exchange).toBeInstanceOf(CustomSsoExchangeFailure);
      expect(exchange).toMatchObject({ consumption: "not_attempted" });
      expect(refresh).toBeInstanceOf(CustomSsoRefreshFailure);
      expect(refresh).toMatchObject({ outcome: "not_attempted" });
      for (const failure of [exchange, refresh]) {
        expect(failure).toMatchObject({
          failure: expect.any(InvalidSsoClientError),
          failureCode: AuthErrorCode.InvalidSsoClient,
          effect: { kind: "none" },
        });
      }
    }
    expect(await f.readFailures()).toBe("1");

    f.acquire.mockResolvedValue({ kind: "present", value: f.client });
    for (const failure of [
      await captureRejection(f.exchange(clientSecret)),
      await captureRejection(f.refresh(clientSecret)),
    ]) {
      expect(failure).toMatchObject({ failureCode: CommonErrorCode.BadRequest, effect: { kind: "none" } });
    }
    expect(await f.readFailures()).toBe("1");
  },
);

test.each(["clientAuthCheck", "clientAuthRecord"] as const)(
  "Redis %s failure aborts exchange and refresh before acquiring the Client",
  async (action) => {
    const f = await operationsFixture();
    const code = await f.authorize();
    f.acquire.mockClear();
    const record = await f.codes.inspectCode(clientCode, code);
    expect(record).not.toBeNull();
    f.codes.failAction(action);
    const exchange = await captureRejection(f.exchange("wrong", code));
    f.codes.failAction(action);
    const refresh = await captureRejection(f.refresh("wrong", refreshToken));

    expect(exchange).toBeInstanceOf(CustomSsoExchangeFailure);
    expect(exchange).toMatchObject({ consumption: "not_attempted" });
    expect(refresh).toBeInstanceOf(CustomSsoRefreshFailure);
    expect(refresh).toMatchObject({ outcome: "not_attempted" });
    for (const failure of [exchange, refresh]) {
      expect(failure).toMatchObject({
        failure: { retryability: RETRYABLE_SERVICE_UNAVAILABLE },
        failureCode: "unavailable",
        effect: { kind: "none" },
      });
    }
    expect(f.authenticate).toHaveBeenCalledTimes(action === "clientAuthCheck" ? 0 : 2);
    expect(f.acquire).not.toHaveBeenCalled();
    expect(await f.readFailures()).toBeNull();
    expect(await f.codes.inspectCode(clientCode, code)).toEqual(record);
  },
);

test("exchange retains failure count through delivery and clears it on success", async () => {
  const f = await operationsFixture();
  const code = await f.authorize();
  expect(await captureRejection(f.exchange("wrong", code))).toBeInstanceOf(CustomSsoClientAuthError);
  const deliver = mock(async (result: CustomSsoExchangeResult) => {
    expect(await f.readFailures()).toBe("1");
    return result;
  });
  const result = await f.exchange(clientSecret, code, deliver);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(await f.codes.inspectToken(result.sid)).not.toBeNull();
  expect(await f.readFailures()).toBeNull();
});

test("Redis clear failure compensates both exchange credentials after delivery preparation", async () => {
  const f = await operationsFixture();
  const code = await f.authorize();
  expect(await captureRejection(f.exchange("wrong", code))).toBeInstanceOf(CustomSsoClientAuthError);
  let issued: CustomSsoExchangeResult | undefined;
  f.codes.failAction("clientAuthClear");
  const failure = await captureRejection(
    f.exchange(clientSecret, code, async (result) => {
      issued = result;
      expect(await f.codes.inspectToken(result.sid)).toBeNull();
      return result;
    }),
  );

  expect(failure).toBeInstanceOf(CustomSsoExchangeFailure);
  expect(failure).toMatchObject({
    failure: { retryability: RETRYABLE_SERVICE_UNAVAILABLE },
    failureCode: "unavailable",
    consumption: "consumed",
    effect: { kind: "token_compensated", status: "removed" },
  });
  if (!issued?.refreshToken) throw new Error("Expected both prepared credentials");
  expect(await f.codes.inspectToken(issued.sid)).toBeNull();
  expect(await f.codes.inspectCode(clientCode, code)).toBeNull();
  expect(await captureRejection(f.refresh(clientSecret, issued.refreshToken))).toMatchObject({
    outcome: "missing",
  });
  expect(await f.readFailures()).toBe("1");
});

test("rotation and grace delivery each clear the shared Redis failure count", async () => {
  const f = await operationsFixture();
  const code = await f.authorize();
  const initial = await f.exchange(clientSecret, code);
  if (!initial.refreshToken) throw new Error("Expected Refresh Token");

  expect(await captureRejection(f.exchange("wrong"))).toBeInstanceOf(CustomSsoClientAuthError);
  const rotated = await f.refresh(clientSecret, initial.refreshToken);
  expect(rotated.refreshToken).not.toBe(initial.refreshToken);
  expect(await f.readFailures()).toBeNull();

  expect(await captureRejection(f.refresh("wrong", initial.refreshToken))).toBeInstanceOf(CustomSsoClientAuthError);
  expect(await f.readFailures()).toBe("1");
  expect(await f.refresh(clientSecret, initial.refreshToken)).toEqual(rotated);
  expect(await f.readFailures()).toBeNull();
});

test("Redis clear failure during a rotation without grace revokes the refreshed credentials", async () => {
  const f = await operationsFixture({ graceWindowMs: 0 });
  const code = await f.authorize();
  const initial = await f.exchange(clientSecret, code);
  if (!initial.refreshToken) throw new Error("Expected Refresh Token");

  let issued: CustomSsoRefreshResult | undefined;
  f.codes.failAction("clientAuthClear");
  const failure = await captureRejection(
    f.refresh(clientSecret, initial.refreshToken, (result) => {
      issued = result;
      return result;
    }),
  );
  expect(failure).toBeInstanceOf(CustomSsoRefreshFailure);
  expect(failure).toMatchObject({
    failure: { retryability: RETRYABLE_SERVICE_UNAVAILABLE },
    failureCode: "unavailable",
    outcome: "consumed",
    effect: { kind: "family_compensated", status: "revoked" },
  });
  if (!issued) throw new Error("Expected prepared refresh credentials");
  expect(await f.codes.inspectToken(issued.sid)).toBeNull();
  expect(await captureRejection(f.refresh(clientSecret, issued.refreshToken))).toMatchObject({ outcome: "missing" });
});
