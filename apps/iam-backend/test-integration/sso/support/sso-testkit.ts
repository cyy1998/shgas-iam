import { expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { createSubjectFactsReader, createSubjectFactsRedisCache } from "@backend/documents/core/user/subject-facts";
import type { ClientSnapshotValue } from "@backend/identity/client-snapshot";
import { ClientSnapshotUnavailableError } from "@backend/identity/client-snapshot";
import { createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import { createClientSecretAuthenticator } from "@backend/identity/client-snapshot/credentials";
import type { SessionKernel } from "@backend/identity/session-kernel";
import { createSessionRedisTestScope } from "@backend/identity/session-kernel/testing";
import type { createSubjectAccessOperations } from "@backend/identity/subject-access";
import {
  createSubjectAccessBarrier,
  requireSubjectAccessOperation,
  SubjectAccessDisabledError,
  type SubjectAccessOperation,
  type SubjectAccessOperationBarrierPort,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import { createRedisSubjectAccessStore, createSubjectAccessBootstrap } from "@backend/identity/subject-access/redis";
import { createSubjectAccessRuntime } from "@backend/identity/subject-access/session-kernel";
import { relations } from "@backend/platform/db/relations";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { createCustomSsoClientAuthRateLimiter } from "@backend/protocols/custom-sso/client-auth-rate-limit";
import type { CustomSsoAuthorizationOptions } from "@backend/protocols/custom-sso/protocol/authorization";
import { createCustomSsoRedisTestScope } from "@backend/protocols/custom-sso/testing";
import type { OidcAuthorizationOptions } from "@backend/protocols/oidc/authorization";
import { createOidcClientAuthRateLimiter } from "@backend/protocols/oidc/client-auth-rate-limit";
import { createOidcSigningKeys } from "@backend/protocols/oidc/signing";
import { createOidcRedisTestScope, signingKeys } from "@backend/protocols/oidc/testing";
import type { OidcTokenResponse } from "@backend/protocols/oidc/wire";
import {
  type CustomSsoCompositionOptions,
  createCustomSsoComposition,
} from "@backend/surfaces/sso/composition/custom-sso";
import { createOidcComposition, type OidcCompositionOptions } from "@backend/surfaces/sso/composition/oidc";
import {
  ClientSsoCallbackType,
  ClientSsoProtocol,
  ClientStatus,
  OidcClientType,
  OidcScope,
  SubjectClaim,
} from "@iam/contracts-core";
import type { SubjectFactsSnapshot } from "@iam/contracts-core/subject-projection";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { createTestResourceCleanupStack, waitForCondition } from "@iam/test-support/external-test-resources";
import { drizzle } from "drizzle-orm/postgres-js";
import { Hono } from "hono";
import type Redis from "ioredis";
import postgres from "postgres";

export const useSsoRedis = useExclusiveRedisTestHarness;
type RedisHarness = ReturnType<ReturnType<typeof useSsoRedis>>;

function protocolFixtureResources(redis: RedisHarness) {
  const resources = createTestResourceCleanupStack();
  const redisStops: Array<() => Promise<void>> = [];
  let stopped = false;
  resources.registerCleanup(async () => {
    const results = await Promise.allSettled(redisStops.map((close) => close()));
    const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    if (failures.length) throw new AggregateError(failures, "Protocol fixture Redis cleanup failed");
  });
  const close = redis.registerStopExecutor(async () => {
    stopped = true;
    await resources.close();
  });
  return {
    resources,
    close,
    trackRedis(stop: () => Promise<void>) {
      redisStops.push(stop);
    },
    assertOpen() {
      if (stopped) throw new Error("Protocol fixture stopped during initialization");
    },
  };
}

export async function expireRedisKey(redis: Redis, key: string, windowMs: number) {
  const ttl = await redis.pttl(key);
  expect(ttl).toBeGreaterThan(0);
  expect(ttl).toBeLessThanOrEqual(windowMs);
  expect(await redis.pexpire(key, 1)).toBe(1);
  await waitForCondition(async () => (await redis.pttl(key)) === -2, {
    timeoutMs: 250,
    intervalMs: 5,
    description: "Redis key expiry",
  });
}

export function createTestUserSession(
  kernel: SessionKernel<SubjectAccessOperation>,
  operations: ReturnType<typeof createSubjectAccessOperations>,
  subjectIdentifier: string,
) {
  return operations.run(async (operation) => {
    const permission = await operation.acquireForAuthentication(subjectIdentifier);
    const { bearer } = await kernel.forOperation(operation).createUserSession({
      subjectIdentifier,
      subjectContext: operation.getSubjectContext(permission),
      amr: ["pwd"],
    });
    return bearer;
  });
}

export async function createWarmSubjectFixture(
  apiRedis: RedisHarness,
  {
    profile,
    userId = 1,
  }: {
    profile: SubjectFactsSnapshot["profile"];
    userId?: number;
  },
) {
  const resources = createTestResourceCleanupStack();
  try {
    const scope = await apiRedis.openScope("warm-subject", ["reader"]);
    resources.registerCleanup(scope.close);
    const redis = scope.clients.reader;
    const subjectIdentifier = randomUUID();
    const now = new Date();
    const keyPrefix = `${scope.keyPrefix}barrier:`;
    const cache = createSubjectFactsRedisCache(redis, { keyPrefix: `${scope.keyPrefix}facts:` });
    const store = createRedisSubjectAccessStore({ redis, keyPrefix });
    const observations = { barrierHits: 0, barrierMisses: 0, factsHits: 0, factsSourceReads: 0, factsSql: 0 };
    const barrier = createSubjectAccessBarrier({
      clock: { nowDate: () => new Date() },
      random: { uuid: randomUUID },
      store: {
        ...store,
        async read(subject) {
          const record = await store.read(subject);
          if (record === null) observations.barrierMisses++;
          else observations.barrierHits++;
          return record;
        },
      },
    });
    const sql = postgres({ host: "127.0.0.1", port: 1, connect_timeout: 1 });
    resources.registerCleanup(() => sql.end());
    const subjectFacts = createSubjectFactsReader({
      cache,
      db: drizzle({
        client: sql,
        relations,
        logger: {
          logQuery() {
            observations.factsSql++;
          },
        },
      }),
      observability: {
        record(observation) {
          if (observation.operation === "cache-read" && observation.outcome === "hit") observations.factsHits++;
          if (observation.operation === "document-load") observations.factsSourceReads++;
        },
      },
    });
    await createSubjectAccessBootstrap({ redis, keyPrefix, random: { uuid: randomUUID } }).seedMany(
      [{ subjectIdentifier, state: "enabled" }],
      now,
    );
    await cache.publish({
      kind: "document",
      userId,
      schemaVersion: 2,
      sourceVersion: "1",
      publishedAt: now.toISOString(),
      subjectIdentifier,
      facts: { profile, employments: [] },
    });
    apiRedis.registerStopExecutor(resources.close);
    return { subject: { subjectIdentifier, barrier, subjectFacts }, observations };
  } catch (error) {
    return await resources.cleanupAfterFailure(error);
  }
}

export interface CustomSsoFixtureOptions {
  codeTtlSeconds?: number;
  tokenTtlSeconds?: number;
  failureEffectTimeoutMs?: number;
  continuationTtlSeconds?: number;
  subjectIdentifier?: string;
  barrier?: SubjectAccessOperationBarrierPort;
  subjectFacts?: { read: (subject: string) => Promise<SubjectFactsSnapshot | null> };
  businessClientCode?: string;
  clients?: CustomSsoCompositionOptions["authorization"]["clients"];
  credentials?: CustomSsoCompositionOptions["access"]["credentials"];
  admission?: CustomSsoAuthorizationOptions["admission"];
  trustProxy?: boolean;
  listEnabledSsoRedirectTargets?: CustomSsoCompositionOptions["listEnabledSsoRedirectTargets"];
}

export async function customSsoFixture(
  apiRedis: RedisHarness,
  {
    codeTtlSeconds = 30,
    tokenTtlSeconds = 45,
    failureEffectTimeoutMs,
    continuationTtlSeconds = 60,
    subjectIdentifier = randomUUID(),
    barrier,
    subjectFacts,
    businessClientCode = "app",
    clients,
    credentials,
    admission,
    trustProxy = true,
    listEnabledSsoRedirectTargets = async () => [],
  }: CustomSsoFixtureOptions = {},
) {
  const url = apiRedis.url;
  const { resources, close, trackRedis, assertOpen } = protocolFixtureResources(apiRedis);
  try {
    const [scope, codes, clientAuthRedis] = await Promise.all([
      createSessionRedisTestScope(url, { user: 120, client: 60 }, trackRedis),
      createCustomSsoRedisTestScope(url, trackRedis),
      createCustomSsoRedisTestScope(url, trackRedis),
    ]);
    scope.close = close;
    const kernel = scope.createFactoryForOperations<SubjectAccessOperation>(requireSubjectAccessOperation);
    const state = {
      generation: randomUUID(),
      permission: "enabled",
      permissionReads: 0,
      factsReads: 0,
      clientReads: 0,
      clientUnavailable: false,
      gatewayAuditFails: false,
      businessAuditFails: false,
    };
    const audits: Array<{ action: string; outcome: string }> = [];
    const warnings: unknown[] = [];
    const logger = {
      info() {},
      warn(fields: unknown) {
        warnings.push(fields);
      },
      error() {},
      bindings: () => ({ sourceApp: "root-test" }),
    };
    let duringFacts: (() => Promise<void>) | undefined;
    let client: ClientSnapshotValue = {
      clientCode: "iam",
      clientName: "IAM",
      status: ClientStatus.Enable,
      admissionEnabled: false,
      admissionFilter: null,
      ssoEnabled: true,
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackType: ClientSsoCallbackType.Business,
        callbackEndpoint: "https://app.example/callback",
        validRedirectUrls: ["https://app.example/callback"],
        subjectClaims: [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileName],
      },
    };
    const loggerOptions = { logger, loginEndpoint: "/portal/login", retryAfterSeconds: 3 };
    const { operations } = createSubjectAccessRuntime(
      kernel,
      barrier ?? {
        async readCommittedTransitionId() {
          state.permissionReads++;
          if (state.permission === "disabled") throw new SubjectAccessDisabledError();
          if (state.permission === "unknown") throw new SubjectAccessUnavailableError();
          return state.generation;
        },
      },
    );
    const composition = createCustomSsoComposition({
      ...loggerOptions,
      clientAuthRateLimiter: createCustomSsoClientAuthRateLimiter({
        redis: clientAuthRedis.redis,
        namespace: codes.namespace,
      }),
      trustProxy,
      operations,
      endpoints: {
        ssoOrigin: "https://iam.example",
        authorizationEndpoint: "/sso/authorize",
        logoutEndpoint: "/sso/logout",
        thirdPartyOAEndpoint: "/sso/thirdparty/oa",
      },
      listEnabledSsoRedirectTargets,
      authorization: {
        kernel,
        clients: clients ?? {
          async acquire(code) {
            state.clientReads++;
            if (state.clientUnavailable) throw new ClientSnapshotUnavailableError();
            return { kind: "present", value: { ...client, clientCode: code } };
          },
        },
        redis: codes.redis,
        namespace: codes.namespace,
        codeTtlSeconds,
        continuationTtlSeconds,
        admission: admission ?? {
          evaluate() {
            throw new Error("Admission requires a published User Document fixture");
          },
        },
      },
      access: {
        tokenTtlSeconds,
        failureEffectTimeoutMs,
        business: {
          audit: {
            async recordAuditLog(input) {
              if (state.businessAuditFails) throw new Error("Business audit unavailable");
              audits.push(input);
            },
          },
          logger,
        },
        managed: {
          audit: {
            async recordAuditLog(input) {
              if (state.gatewayAuditFails) throw new Error("Gateway audit unavailable");
              audits.push(input);
            },
          },
          logger,
        },
        credentials: credentials ?? {
          async authenticate(clientCode, secret) {
            if (secret === "unknown") throw new SubjectAccessUnavailableError();
            return secret === "business-secret" ? { clientCode } : null;
          },
        },
      },
      subjectFacts: subjectFacts ?? {
        async read() {
          state.factsReads++;
          await duringFacts?.();
          return {
            subjectIdentifier,
            sourceVersion: "1",
            profile: { username: "138550", name: "已发布资料", phone: null },
            employments: [],
          };
        },
      },
    });
    const app = new Hono();
    app.onError(createErrorHandler(logger));
    app.route("/sso", composition.router);
    assertOpen();
    return {
      ...composition,
      app,
      scope,
      close,
      codes,
      clientAuthRedis,
      kernel,
      state,
      businessClientCode,
      audits,
      warnings,
      subjectIdentifier,
      operations,
      login: () => createTestUserSession(kernel, operations, subjectIdentifier),
      setClient(value: ClientSnapshotValue) {
        client = value;
      },
      getClient: () => client,
      duringFacts(action: () => Promise<void>) {
        duringFacts = action;
      },
    };
  } catch (failure) {
    return await resources.cleanupAfterFailure(failure);
  }
}

export { signingKeys } from "@backend/protocols/oidc/testing";

let signingKeyJson: { currentJwkJson: string; previousJwkJson: string } | undefined;

export function ssoSigningKeyJson() {
  signingKeyJson ??= { currentJwkJson: signingKeys(), previousJwkJson: signingKeys("previous") };
  return signingKeyJson;
}

let oidcSigning: ReturnType<typeof createOidcSigningKeys> | undefined;
export interface OidcFixtureOptions {
  ttl?: { code: number; continuation: number };
  withTokens?: boolean;
  listen?: boolean;
  tokenTtlSeconds?: number;
  subjectIdentifier?: string;
  barrier?: SubjectAccessOperationBarrierPort;
  subjectFacts?: { read: (subjectIdentifier: string) => Promise<SubjectFactsSnapshot | null> };
  secureCookies?: boolean;
  clientAuthWindowSeconds?: number;
  trustProxy?: boolean;
  joint?: boolean;
  issuer?: string;
  authorization?: { admission?: OidcAuthorizationOptions["admission"] };
}

export async function oidcFixture(
  apiRedis: RedisHarness,
  {
    ttl = { code: 30, continuation: 60 },
    withTokens = false,
    listen = false,
    tokenTtlSeconds = 45,
    subjectIdentifier = randomUUID(),
    barrier,
    subjectFacts,
    secureCookies = true,
    clientAuthWindowSeconds,
    trustProxy = true,
    joint = false,
    issuer = "https://iam.example/oidc",
    authorization = {},
  }: OidcFixtureOptions = {},
) {
  const url = apiRedis.url;
  const { resources, close, trackRedis, assertOpen } = protocolFixtureResources(apiRedis);
  try {
    const [scope, oidcState, customState] = await Promise.all([
      createSessionRedisTestScope(url, { user: 120, client: 60 }, trackRedis),
      createOidcRedisTestScope(url, trackRedis),
      joint ? createCustomSsoRedisTestScope(url, trackRedis) : undefined,
    ]);
    const kernel = scope.createFactoryForOperations<SubjectAccessOperation>(requireSubjectAccessOperation);
    const clientId = `oidc-${randomUUID()}`;
    const generation = randomUUID();
    const state = {
      permission: "enabled",
      reads: 0,
      acquisitions: 0,
      sourceReads: 0,
      clientFailure: false,
      credentialReads: 0,
      secretFailure: false,
      factReads: 0,
      factFailure: false,
      signFailure: false,
      signatures: 0,
      failClientAuthClear: false,
    };
    let client: ClientSnapshotValue = {
      clientCode: clientId,
      clientName: "OIDC application",
      status: ClientStatus.Enable,
      ssoEnabled: true,
      admissionEnabled: false,
      admissionFilter: null,
      ssoConfig: {
        protocol: ClientSsoProtocol.Oidc,
        clientType: OidcClientType.Public,
        redirectUris: ["https://rp.example/callback"],
        postLogoutRedirectUris: [],
        allowedScopes: [
          OidcScope.OpenId,
          OidcScope.Profile,
          OidcScope.Phone,
          OidcScope.IamEmployments,
          OidcScope.IamAuthorization,
        ],
      },
    };
    const otherClients = new Map<string, ClientSnapshotValue>();
    const snapshots = createClientSnapshots({
      redis: oidcState.redis,
      source: {
        async loadClient(code) {
          state.sourceReads++;
          return code === clientId ? client : (otherClients.get(code) ?? null);
        },
        async loadCredential() {
          state.credentialReads++;
          return {
            secret: "current secret:+",
            credentialId: generation,
            updatedAt: new Date().toISOString(),
          };
        },
      },
    });
    const credentials = createClientSecretAuthenticator({
      async acquire(code) {
        if (state.secretFailure) throw new Error("Secret unavailable");
        return await snapshots.credential.acquire(code);
      },
    });
    oidcSigning ??= createOidcSigningKeys(ssoSigningKeyJson());
    const signing = oidcSigning;
    const reports: unknown[] = [];
    const protocolReports: unknown[] = [];
    const logger = {
      info() {},
      warn(report: unknown) {
        if (report && typeof report === "object" && "event" in report && report.event === "oidc_protocol_error") {
          protocolReports.push(report);
        } else {
          reports.push(report);
        }
      },
      error(report: unknown) {
        protocolReports.push(report);
      },
    };
    const { operations } = createSubjectAccessRuntime(
      kernel,
      barrier ?? {
        async readCommittedTransitionId() {
          state.reads++;
          if (state.permission === "disabled") throw new SubjectAccessDisabledError();
          if (state.permission === "unknown") throw new SubjectAccessUnavailableError();
          return generation;
        },
      },
    );
    const clients = {
      async acquire(code: string) {
        state.acquisitions++;
        if (state.clientFailure) throw new Error("Snapshot unavailable");
        return await snapshots.client.acquire(code);
      },
    };
    const facts = subjectFacts ?? {
      async read() {
        state.factReads++;
        if (!withTokens || state.factFailure) throw new Error("Subject Facts unavailable");
        return {
          subjectIdentifier,
          sourceVersion: "1",
          profile: { username: "test", name: "测试", phone: "17721462865" },
          employments: [],
        };
      },
    };
    const custom =
      customState &&
      createCustomSsoComposition({
        clientAuthRateLimiter: createCustomSsoClientAuthRateLimiter({
          redis: customState.redis,
          namespace: customState.namespace,
        }),
        trustProxy,
        authorization: {
          kernel,
          clients,
          admission: {
            evaluate() {
              throw new Error("Custom SSO admission is not configured in this fixture");
            },
          },
          redis: customState.redis,
          namespace: customState.namespace,
          codeTtlSeconds: ttl.code,
          continuationTtlSeconds: ttl.continuation,
        },
        access: { credentials, tokenTtlSeconds },
        subjectFacts: facts,
        operations,
        logger,
        loginEndpoint: "/portal/login",
        retryAfterSeconds: 3,
        listEnabledSsoRedirectTargets: async () => [],
      });
    const oidcOptions: Omit<OidcCompositionOptions, "issuer"> = {
      operations,
      subjectFacts: facts,
      logger,
      loginEndpoint: "/portal/login",
      secureCookies,
      trustProxy,
      clientAuthRateLimiter:
        clientAuthWindowSeconds === undefined
          ? undefined
          : createOidcClientAuthRateLimiter({
              redis: {
                async eval(script, count, ...args) {
                  if (state.failClientAuthClear && script === "return redis.call('DEL',KEYS[1])") {
                    state.failClientAuthClear = false;
                    throw new Error("Injected Client authentication clear failure");
                  }
                  return await oidcState.adapter.eval(script, count, ...args);
                },
              },
              namespace: oidcState.namespace,
              windowSeconds: clientAuthWindowSeconds,
            }),
      authorization: {
        kernel,
        clients,
        admission: authorization.admission ?? {
          evaluate() {
            throw new Error("OIDC admission is not configured in this fixture");
          },
        },
        redis: oidcState.adapter,
        namespace: oidcState.namespace,
        codeTtlSeconds: ttl.code,
        continuationTtlSeconds: ttl.continuation,
      },
      logout: { verification: signing, confirmationTtlSeconds: ttl.continuation },
      ...(withTokens
        ? {
            tokens: {
              credentials,
              tokenTtlSeconds,
              failureEffectTimeoutMs: 25,
              signing: {
                jwks: signing.jwks,
                async sign(claims: Record<string, unknown>) {
                  state.signatures++;
                  if (state.signFailure) throw new Error("Signing unavailable");
                  return await signing.sign(claims);
                },
              },
            },
          }
        : {}),
    };
    const challenge = createHash("sha256").update("v".repeat(43)).digest("base64url");
    const parameters = (extra: Record<string, string> = {}) =>
      new URLSearchParams({
        client_id: clientId,
        redirect_uri: "https://rp.example/callback",
        response_type: "code",
        scope: "openid profile",
        state: "rp-state",
        code_challenge: challenge,
        code_challenge_method: "S256",
        ...extra,
      });
    const cookies = new Map<string, string>();
    function storeCookies(response: Response) {
      for (const header of response.headers.getSetCookie()) {
        const match = /^([^=]+)=([^;]*)/u.exec(header);
        if (match) cookies.set(match[1]!, match[2]!);
      }
    }
    async function login() {
      const token = await createTestUserSession(kernel, operations, subjectIdentifier);
      cookies.set("global_session", token);
      return token;
    }
    const preparedAccessTokens: string[] = [];
    function startIssuer(issuer: string) {
      const composition = createOidcComposition({ ...oidcOptions, issuer });
      // Observe the public delivery value before HTTP finalization; keep real owner persistence and failure handling.
      if (composition.oidcTokens) {
        const forOperation = composition.oidcTokens.forOperation.bind(composition.oidcTokens);
        composition.oidcTokens.forOperation = (operation, issuer) => {
          const scope = forOperation(operation, issuer);
          return {
            ...scope,
            async exchange(input, deliver) {
              return await scope.exchange(input, async (value) => {
                preparedAccessTokens.push(value.access_token);
                return await deliver(value);
              });
            },
          };
        };
      }
      const app = new Hono();
      if (joint) app.onError(createErrorHandler(logger));
      app.route("/oidc", composition.router);
      if (custom) app.route("/sso", custom.router);
      const server = listen ? Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch }) : undefined;
      if (server) resources.registerCleanup(() => server.stop(true));
      async function request(path: string, options: RequestInit = {}) {
        const input = {
          ...(joint ? { signal: AbortSignal.timeout(5000) } : {}),
          ...options,
          redirect: "manual" as const,
          headers: {
            Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join("; "),
            ...options.headers,
          },
        };
        const response = server
          ? await fetch(`${server.url.origin}${path}`, input)
          : await app.request(path, input, { server: { requestIP: () => ({ address: "127.0.0.1" }) } });
        storeCookies(response);
        return response;
      }
      async function authorize(extra: Record<string, string> = {}, method = "GET") {
        const params = parameters(extra);
        return method === "GET"
          ? await request(`/oidc/auth?${params}`)
          : await request("/oidc/auth", {
              method,
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: params,
            });
      }
      return { ...composition, issuer, app, request, authorize };
    }
    assertOpen();
    return {
      ...startIssuer(issuer),
      ...custom,
      operations,
      startIssuer,
      preparedAccessTokens,
      reports,
      protocolReports,
      oidcState,
      customState,
      scope,
      kernel,
      state,
      clientId,
      subjectIdentifier,
      cookies,
      login,
      parameters,
      signing,
      close,
      addClient(code: string) {
        otherClients.set(code, { ...client, clientCode: code });
      },
      async setClient(transform: (value: ClientSnapshotValue) => ClientSnapshotValue) {
        client = transform(client);
        await snapshots.invalidateClient(clientId);
      },
    };
  } catch (failure) {
    return await resources.cleanupAfterFailure(failure);
  }
}

export async function userInfoFixture(
  apiRedis: RedisHarness,
  options: Pick<OidcFixtureOptions, "subjectFacts" | "authorization"> = {},
) {
  const resources = createTestResourceCleanupStack();
  try {
    const f = await oidcFixture(apiRedis, { withTokens: true, ...options });
    resources.registerCleanup(f.close);
    await f.login();
    async function issue(scope = "openid", client = f.clientId) {
      const response = await f.authorize({ scope, client_id: client });
      expect(response.status).toBe(303);
      const code = new URL(response.headers.get("Location")!).searchParams.get("code")!;
      const record = await f.oidcState.readCode(client, code);
      if (!record) throw new Error("Expected issued OIDC Code");
      const exchanged = await f.request("/oidc/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: client,
          grant_type: "authorization_code",
          code,
          redirect_uri: "https://rp.example/callback",
          code_verifier: "v".repeat(43),
        }),
      });
      expect(exchanged.status).toBe(200);
      const value: OidcTokenResponse = await exchanged.json();
      return {
        ...value,
        record,
        target: {
          kind: "clientSession" as const,
          id: record.clientSessionId,
          instance: record.clientSessionInstance,
          userSessionId: record.userSessionId,
          subjectIdentifier: f.subjectIdentifier,
          clientId: client,
        },
      };
    }
    async function scopes(values: OidcScope[]) {
      await f.setClient((value) => ({
        ...value,
        ssoConfig:
          value.ssoConfig?.protocol === ClientSsoProtocol.Oidc ? { ...value.ssoConfig, allowedScopes: values } : null,
      }));
    }
    async function me(bearer: string, method = "GET", headers: Record<string, string> = {}) {
      return await f.request("/oidc/me", {
        method,
        headers: { Authorization: `Bearer ${bearer}`, ...headers },
      });
    }
    return { ...f, issue, scopes, me };
  } catch (failure) {
    return await resources.cleanupAfterFailure(failure);
  }
}

export async function businessFixture(
  apiRedis: RedisHarness,
  options: CustomSsoFixtureOptions & { listen?: boolean } = {},
) {
  const resources = createTestResourceCleanupStack();
  try {
    const f = await customSsoFixture(apiRedis, options);
    resources.registerCleanup(f.close);
    const server = options.listen ? Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: f.app.fetch }) : undefined;
    if (server) resources.registerCleanup(() => server.stop(true));
    const close = apiRedis.registerStopExecutor(resources.close);
    const request = (path: string, init?: RequestInit) =>
      server
        ? fetch(new URL(path, server.url), { ...init, redirect: "manual" })
        : f.app.request(path, init, {
            server: { requestIP: () => ({ address: "127.0.0.1" }) },
          });
    const root = await f.login();
    async function authorize(
      client = f.businessClientCode,
      bearer = root,
      redirectUrl = "https://app.example/callback",
    ) {
      const response = await request(`/sso/authorize?${new URLSearchParams({ client, redirectUrl })}`, {
        headers: { Cookie: `global_session=${bearer}` },
      });
      expect(response.status).toBe(302);
      return new URL(response.headers.get("location")!).searchParams.get("code")!;
    }
    const exchange = (
      code: string,
      secret = "business-secret",
      suffix = "",
      redirect = "https://app.example/callback",
      client = f.businessClientCode,
      forwardedFor?: string,
    ) =>
      request(`/sso/token${suffix}`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${client}:${secret}`).toString("base64")}`,
          ...(forwardedFor === undefined ? {} : { "X-Forwarded-For": forwardedFor }),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ code, redirect_uri: redirect }),
      });
    const use = (sid: string, client = f.businessClientCode, authz = false) =>
      request(authz ? "/sso/authz" : "/sso/user-info", {
        headers: { Authorization: sid, Client: client, "X-Forwarded-Uri": "/home" },
      });
    async function target(code: string, client = f.businessClientCode) {
      return await f.operations.run(async (operation) => {
        const result = await f.kernel.forOperation(operation).observeClientSessionForRevocation({
          userSessionId: code.split(".")[1]!,
          clientSessionId: code.split(".")[2]!,
          clientId: client,
        });
        if (result.status !== "resolved") throw new Error("Test target missing");
        return result.value.target;
      });
    }
    return {
      ...f,
      root,
      request,
      authorize,
      exchange,
      use,
      target,
      close,
    };
  } catch (failure) {
    return await resources.cleanupAfterFailure(failure);
  }
}
