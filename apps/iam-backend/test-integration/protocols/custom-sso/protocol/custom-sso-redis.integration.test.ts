import { expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { ClientSnapshotReader, ClientSnapshotValue } from "@backend/identity/client-snapshot";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { hashFixedWindowKeyParts } from "@backend/platform/runtime/redis/fixed-window-counter";
import type { AcceptedAuthorization, CustomSsoCodeRecord } from "@backend/protocols/custom-sso/protocol/state";
import { codeDigest, createCustomSsoState, randomHandle } from "@backend/protocols/custom-sso/protocol/state";
import { CustomSsoStateUnavailableError } from "@backend/protocols/custom-sso/protocol/state-redis";
import {
  type CustomSsoTokenRecord,
  createCustomSsoTokenState,
  tokenDigest,
} from "@backend/protocols/custom-sso/protocol/token-state";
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
import { createCustomSsoRedisTestScope } from "@backend/protocols/custom-sso/testing";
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

async function fixture() {
  const { clients, keyPrefix } = await harness().openScope("custom-sso", ["writer", "reader"]);
  const namespace = keyPrefix.slice(0, -1);
  return {
    redis: clients.reader,
    prefix: `${keyPrefix}custom-sso:v1:`,
    tokens: createCustomSsoTokenState(clients.writer, namespace),
    writer: createCustomSsoState(clients.writer, namespace),
    reader: createCustomSsoState(clients.reader, namespace),
  };
}

function acceptedCode(): CustomSsoCodeRecord {
  const issuedAt = Date.now();
  return {
    ...authorization,
    version: 1,
    protocol: "custom_sso",
    codeId: randomHandle(),
    userSessionId: randomUUID(),
    clientSessionId: randomUUID(),
    userSessionInstance: randomUUID(),
    clientSessionInstance: randomUUID(),
    issuedAt,
    expiresAt: issuedAt + 30_000,
  };
}

test("atomic Code consumption allows one winner across Redis connections", async () => {
  const { writer, reader } = await fixture();
  const record = acceptedCode();
  await writer.saveCode(record);
  const code = `${record.codeId}.${record.userSessionId}.${record.clientSessionId}`;
  expect(await reader.takeCode("other", record)).toEqual({ kind: "missing" });
  expect(await reader.readCode(record.clientCode, code)).toEqual(record);
  const taken = await releaseTogether([
    () => writer.takeCode(record.clientCode, record),
    () => reader.takeCode(record.clientCode, record),
  ]);
  expect(taken.map(({ kind }) => kind).sort()).toEqual(["code", "missing"]);
  const winner = taken.find(({ kind }) => kind === "code");
  if (winner?.kind !== "code") throw new Error("Expected the consumed Code");
  expect(JSON.parse(winner.raw)).toEqual(record);
  expect(winner.now).toBeGreaterThanOrEqual(record.issuedAt);
  expect(await reader.readCode(record.clientCode, code)).toBeNull();
});

test("Redis expires the Code at a shortened PEXPIRE deadline", async () => {
  const { writer, reader, redis, prefix } = await fixture();
  const record = acceptedCode();
  await writer.saveCode(record);
  const code = `${record.codeId}.${record.userSessionId}.${record.clientSessionId}`;
  const key = `${prefix}code:${codeDigest(record.clientCode, record)}`;
  expect(await redis.pexpiretime(key)).toBe(record.expiresAt);
  expect(await reader.readCode(record.clientCode, code)).toEqual(record);
  expect(await redis.pexpire(key, 5)).toBe(1);
  await waitForCondition(async () => (await redis.pttl(key)) === -2, { description: "Custom SSO Code expiry" });
  expect(await reader.readCode(record.clientCode, code)).toBeNull();
  expect(await writer.takeCode(record.clientCode, record)).toEqual({ kind: "missing" });
});

test("a Code tombstone retains the Token digest until the original Code deadline", async () => {
  const { writer, reader, redis, prefix } = await fixture();
  const record = acceptedCode();
  const digest = tokenDigest(randomHandle());
  const key = `${prefix}code-used:${codeDigest(record.clientCode, record)}`;
  await writer.saveCode(record);
  expect((await writer.takeCode(record.clientCode, record)).kind).toBe("code");
  await writer.saveCodeTombstone(record, digest);
  expect(await redis.pexpiretime(key)).toBe(record.expiresAt);
  expect(await reader.takeCode(record.clientCode, record)).toEqual({ kind: "replayed", tokenDigest: digest });
  expect(await redis.pexpire(key, 5)).toBe(1);
  await waitForCondition(async () => (await redis.pttl(key)) === -2, {
    description: "Custom SSO Code tombstone expiry",
  });
  expect(await reader.takeCode(record.clientCode, record)).toEqual({ kind: "missing" });
  await writer.saveCodeTombstone({ ...record, expiresAt: Date.now() - 1000 }, digest);
  expect(await redis.exists(key)).toBe(0);
});

test("continuation preserves original parameters, binds the browser, and is consumed once", async () => {
  const { writer, reader } = await fixture();
  const handle = await writer.saveContinuation(authorization, "original-browser", 60);
  expect(await reader.readContinuation(handle, "other-browser")).toBeNull();
  expect(await reader.consumeContinuation(handle, "other-browser")).toBe(false);
  expect(await reader.readContinuation(handle, "original-browser")).toMatchObject(authorization);
  const resumed = await releaseTogether([
    () => writer.consumeContinuation(handle, "original-browser"),
    () => reader.consumeContinuation(handle, "original-browser"),
  ]);
  expect(resumed.sort()).toEqual([false, true]);
  expect(await reader.readContinuation(handle, "original-browser")).toBeNull();
});

test("Token state writes v2 without purpose and removes the exact record", async () => {
  const { redis, tokens, prefix } = await fixture();
  const record = tokenRecord();
  const bearer = randomHandle();
  const key = `${prefix}token:${tokenDigest(bearer)}`;
  await tokens.save(bearer, record);
  const raw = await redis.get(key);
  expect(JSON.parse(raw!)).toEqual(record);
  expect(await redis.pexpiretime(key)).toBe(record.expiresAt);
  expect(await tokens.remove(bearer, { ...record, tokenId: randomUUID() })).toBe("replaced");
  expect(await tokens.remove(bearer, record)).toBe("removed");
  expect(await tokens.remove(bearer, record)).toBe("missing");
  expect(await tokens.read(bearer)).toBeNull();
});

test("revocation by digest deletes only the selected Token", async () => {
  const { tokens } = await fixture();
  const bearer = randomHandle();
  const sibling = randomHandle();
  const record = tokenRecord();
  await tokens.save(bearer, record);
  await tokens.save(sibling, { ...record, tokenId: randomUUID() });
  const invalid = await captureRejection(tokens.revokeByDigest("invalid"));
  expect(invalid).toBeInstanceOf(CustomSsoStateUnavailableError);
  expect(invalid).toMatchObject({ outcome: "corrupt" });
  expect(await tokens.read(bearer)).not.toBeNull();
  expect(await tokens.revokeByDigest(tokenDigest(bearer))).toBe("removed");
  expect(await tokens.revokeByDigest(tokenDigest(bearer))).toBe("missing");
  expect(await tokens.read(bearer)).toBeNull();
  expect(await tokens.read(sibling)).not.toBeNull();
});

test.each(["business", "managed"])("Token state reads v1 %s records as v2 without rewriting Redis", async (purpose) => {
  const { redis, tokens, prefix } = await fixture();
  const record = tokenRecord();
  const bearer = randomHandle();
  const key = `${prefix}token:${tokenDigest(bearer)}`;
  const legacy = JSON.stringify({ ...record, version: 1, purpose });
  await redis.set(key, legacy, "PXAT", record.expiresAt);
  const read = await tokens.read(bearer);
  expect(read?.record).toEqual(record);
  expect(read?.remainingSeconds).toBeGreaterThan(0);
  expect(await redis.get(key)).toBe(legacy);
});

function tokenRecord(): CustomSsoTokenRecord {
  const issuedAt = Date.now();
  return {
    version: 2,
    protocol: "custom_sso",
    tokenId: randomUUID(),
    clientCode: authorization.clientCode,
    userSessionId: randomUUID(),
    clientSessionId: randomUUID(),
    userSessionInstance: randomUUID(),
    clientSessionInstance: randomUUID(),
    issuedAt,
    expiresAt: issuedAt + 30_000,
  };
}

const clientCode = authorization.clientCode;
const clientIp = "192.0.2.10";
const clientSecret = "valid-secret";
const refreshToken = `cr_${"r".repeat(43)}`;

async function operationsFixture({ graceWindowMs }: { graceWindowMs?: number } = {}) {
  const redis = harness();
  const { clients, keyPrefix } = await redis.openScope("custom-sso-operations", ["sessions", "reader"]);
  const codes = await createCustomSsoRedisTestScope(redis.url, redis.registerStopExecutor);
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis: clients.sessions,
    namespace: keyPrefix.slice(0, -1),
    assertOperationActive: requireSubjectAccessOperation,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 120, clientSessionTtlSeconds: 60 }),
  });
  const operations = createSubjectAccessOperations({
    store: { read: async () => ({ kind: "present", enabled: true, accessVersion: 1 }) },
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
  const shared = { kernel, clients: { acquire }, redis: codes.redis, namespace: codes.namespace };
  const custom = createCustomSsoOperations({
    ...shared,
    credentials: { authenticate },
    projection: { resolve: async ({ subjectIdentifier }) => ({ subjectIdentifier }) },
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
    return await operations.run(async (operation) => {
      const subjectIdentifier = randomUUID();
      const subjectContext = await operation.acquireForLogin(subjectIdentifier);
      const { bearer } = await kernel.forOperation(operation).createUserSession({
        subjectIdentifier,
        subjectContext,
        amr: ["pwd"],
      });
      const granted = await authorize.forOperation(operation).authorize({
        clientCode,
        redirectUrl: authorization.redirectUrl,
        globalSessionToken: bearer,
      });
      if (granted.kind !== "granted") throw new Error("Expected authorization");
      return granted.code;
    });
  }

  function exchange(
    secret: string,
    code = "",
    deliver?: (result: CustomSsoExchangeResult) => Promise<CustomSsoExchangeResult>,
  ) {
    return operations.run((operation) =>
      custom.forOperation(operation).exchange(
        {
          ...identity,
          clientSecret: secret,
          code,
          redirectUri: authorization.redirectUrl,
          invalidParameters: code === "",
        },
        deliver,
      ),
    );
  }

  function refresh(secret: string, bearer = "", deliver?: (result: CustomSsoRefreshResult) => CustomSsoRefreshResult) {
    return operations.run((operation) =>
      custom.forOperation(operation).refresh(
        {
          ...identity,
          clientSecret: secret,
          refreshToken: bearer,
          invalidParameters: bearer === "",
        },
        deliver,
      ),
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
      expect(await f.codes.inspectToken(result.sid)).not.toBeNull();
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
