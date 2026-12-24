import { expect } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { createSubjectFactsReader, createSubjectFactsRedisCache } from "@backend/documents/core/user/subject-facts";
import type { ClientSnapshotValue } from "@backend/identity/client-snapshot";
import {
  ClientSnapshotUnavailableError,
  createClientSecretAuthenticator,
  createClientSnapshots,
} from "@backend/identity/client-snapshot";
import type { SessionKernel } from "@backend/identity/session-kernel";
import { createSessionPostgresTestScope } from "@backend/identity/session-kernel/testing";
import { createSubjectAccessSessionStack, SubjectAccessUnavailableError } from "@backend/identity/subject-access";
import type { Database } from "@backend/platform/db";
import { relations } from "@backend/platform/db/relations";
import { users } from "@backend/platform/db/schema/public";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { testSsoPeppers, testSsoSlot } from "@backend/platform/db/testing/seed";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { createCustomSsoLoginContinuation } from "@backend/protocols/custom-sso/auth";
import type { CustomSsoAuthorizationOptions } from "@backend/protocols/custom-sso/sso";
import { createCustomSsoPostgresTestScope } from "@backend/protocols/custom-sso/testing";
import { createOidcLoginContinuation } from "@backend/protocols/oidc/auth";
import type { OidcAuthorizationOptions } from "@backend/protocols/oidc/sso";
import { createOidcSigningKeys, OidcTokenResponseSchema } from "@backend/protocols/oidc/sso";
import { createOidcPostgresTestScope, signingKeys } from "@backend/protocols/oidc/testing";
import {
  type CustomSsoCompositionOptions,
  createCustomSsoComposition,
  createOidcComposition,
  type OidcCompositionOptions,
} from "@backend/surfaces/sso/bootstrap";
import { ClientSsoProtocol, ClientStatus, OidcClientType, OidcScope, SubjectClaim } from "@iam/contracts-core";
import type { SubjectFactsSnapshot } from "@iam/contracts-core/subject-projection";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { createTestResourceCleanupStack, waitForCondition } from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { Hono } from "hono";
import type Redis from "ioredis";
import postgres from "postgres";
export function useSsoRedis() {
  const redis = useExclusiveRedisTestHarness();
  const pg = useDrizzlePostgresTestHarness();
  return () => ({ ...redis(), db: pg().db });
}
async function ensureSubject(db: Database, subjectIdentifier: string) {
  if (!(await db.$count(users, eq(users.subjectIdentifier, subjectIdentifier))))
    await seedUser(db, { subjectIdentifier });
}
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

export async function createTestUserSession(
  { kernel, checkLogin }: ReturnType<typeof createSubjectAccessSessionStack>,
  subjectIdentifier: string,
) {
  const account = await checkLogin(subjectIdentifier);
  const { bearer } = await kernel.run((sessions) => sessions.createUserSession({ ...account, amr: ["pwd"] }));
  return bearer;
}

export function inspectOidcToken(kernel: SessionKernel, issuer: string, bearer: string) {
  return kernel.run(async (sessions) => {
    const verified = await sessions.verifyAccessToken({ bearer, protocol: "oidc", expectedIssuer: issuer });
    if (!verified) throw new Error("Expected an active OIDC access token");
    const { userSession, clientSession } = verified.observation;
    return { userSession, clientSession, token: verified.token };
  });
}

function createFixtureSessions(
  db: Database,
  resources: ReturnType<typeof createTestResourceCleanupStack>,
  onAccountRead: () => void,
) {
  const ttl = { user: 120, client: 60 };
  const scope = createSessionPostgresTestScope(db, ttl);
  const kernel = scope.createKernel();
  const { checkLogin } = createSubjectAccessSessionStack({
    db,
    readSessionTtls: async () => ({ userSessionTtlSeconds: ttl.user, clientSessionTtlSeconds: ttl.client }),
  });
  const options = db.$client.options;
  const previous = options.debug;
  options.debug = (connection, query, parameters, types) => {
    if (typeof previous === "function") previous(connection, query, parameters, types);
    if (/\bfrom\s+"user"(?:\s|$)/iu.test(query) && !/\bfor\s+share\b/iu.test(query)) onAccountRead();
  };
  resources.registerCleanup(() => {
    options.debug = previous;
  });
  return { scope, kernel, checkLogin };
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
    const cache = createSubjectFactsRedisCache(redis);
    const observations = { factsHits: 0, factsSourceReads: 0, factsSql: 0 };
    const sql = postgres({ host: "127.0.0.1", port: 1, connect_timeout: 1 });
    resources.registerCleanup(() => sql.end());
    const db = apiRedis.db;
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
    await cache.write({
      kind: "document",
      userId,
      schemaVersion: 2,
      sourceVersion: "1",
      publishedAt: now.toISOString(),
      subjectIdentifier,
      facts: { profile, employments: [] },
    });
    apiRedis.registerStopExecutor(resources.close);
    return { subject: { subjectIdentifier, db, subjectFacts }, observations };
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
  db?: Database;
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
    db = apiRedis.db,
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
    const codes = await createCustomSsoPostgresTestScope(db, url, trackRedis);

    const state = {
      generation: 1,
      permissionReads: 0,
      factsReads: 0,
      clientReads: 0,
      clientUnavailable: false,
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
        callbackEndpoints: ["https://app.example/callback"],
        validRedirectUrls: ["https://app.example/callback"],
        subjectClaims: [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileName],
      },
    };
    const loggerOptions = { logger, loginEndpoint: "/portal/login", retryAfterSeconds: 3 };
    await ensureSubject(db, subjectIdentifier);
    const sessions = createFixtureSessions(db, resources, () => {
      state.permissionReads++;
    });
    const { scope, kernel } = sessions;
    const continuationClients: CustomSsoAuthorizationOptions["clients"] = clients ?? {
      async acquire(code) {
        state.clientReads++;
        if (state.clientUnavailable) throw new ClientSnapshotUnavailableError();
        return { kind: "present", value: { ...client, clientCode: code } };
      },
    };
    const composition = createCustomSsoComposition({
      ...loggerOptions,
      trustProxy,
      endpoints: {
        ssoOrigin: "https://iam.example",
        authorizationEndpoint: "/sso/authorize",
        logoutEndpoint: "/sso/logout",
        thirdPartyOAEndpoint: "/sso/thirdparty/oa",
      },
      listEnabledSsoRedirectTargets,
      authorization: {
        kernel,
        db: codes.db,
        clients: continuationClients,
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
      customLogin: createCustomSsoLoginContinuation({ kernel, clients: continuationClients, db: codes.db }),
      app,
      scope,
      close,
      codes,
      kernel,
      state,
      businessClientCode,
      audits,
      warnings,
      subjectIdentifier,
      login: () => createTestUserSession(sessions, subjectIdentifier),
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

export const OidcCodeTokenResponseSchema = OidcTokenResponseSchema.required({ id_token: true });

let oidcSigning: ReturnType<typeof createOidcSigningKeys> | undefined;
export interface OidcFixtureOptions {
  clientId?: string;
  ttl?: { code: number; continuation: number };
  withTokens?: boolean;
  listen?: boolean;
  tokenTtlSeconds?: number;
  refreshTokenGraceWindowMs?: number;
  failureEffectTimeoutMs?: number;
  subjectIdentifier?: string;
  db?: Database;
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
    clientId = `oidc-${randomUUID()}`,
    ttl = { code: 30, continuation: 60 },
    withTokens = false,
    listen = false,
    tokenTtlSeconds = 45,
    refreshTokenGraceWindowMs,
    failureEffectTimeoutMs,
    subjectIdentifier = randomUUID(),
    db = apiRedis.db,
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
    const [oidcState, customState] = await Promise.all([
      createOidcPostgresTestScope(db, url, trackRedis),
      joint ? createCustomSsoPostgresTestScope(db, url, trackRedis) : undefined,
    ]);
    const credentialId = randomUUID();
    const state = {
      generation: 1,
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
          OidcScope.IamCustomAttributes,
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
      },
    });
    const credentials = createClientSecretAuthenticator(
      {
        async loadActiveSlots(code) {
          if (state.secretFailure) throw new Error("Secret unavailable");
          state.credentialReads++;
          return [{ ...testSsoSlot(code, "current secret:+"), credentialId }];
        },
        async recordPreviousSlotUsed() {},
      },
      testSsoPeppers,
    );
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
    await ensureSubject(db, subjectIdentifier);
    const sessions = createFixtureSessions(db, resources, () => {
      state.reads++;
    });
    const { scope, kernel } = sessions;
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
        trustProxy,
        authorization: {
          kernel,
          db: customState.db,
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
        access: { credentials, tokenTtlSeconds, refreshTokenGraceWindowMs, failureEffectTimeoutMs },
        subjectFacts: facts,
        logger,
        loginEndpoint: "/portal/login",
        retryAfterSeconds: 3,
        listEnabledSsoRedirectTargets: async () => [],
      });
    const oidcOptions: Omit<OidcCompositionOptions, "issuer"> = {
      subjectFacts: facts,
      logger,
      loginEndpoint: "/portal/login",
      secureCookies,
      trustProxy,
      authorization: {
        kernel,
        db: oidcState.db,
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
              ...(clientAuthWindowSeconds === undefined
                ? {}
                : { clientAuthRateLimit: { windowSeconds: clientAuthWindowSeconds } }),
              tokenTtlSeconds,
              refreshTokenGraceWindowMs,
              failureEffectTimeoutMs: failureEffectTimeoutMs ?? 25,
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
    async function login(subject = subjectIdentifier) {
      const token = await createTestUserSession(sessions, subject);
      cookies.set("global_session", token);
      return token;
    }
    const preparedAccessTokens: string[] = [];
    const oidcLogin = createOidcLoginContinuation(oidcOptions.authorization);
    function startIssuer(issuer: string) {
      const composition = createOidcComposition({ ...oidcOptions, issuer });
      // Observe the public delivery value before HTTP finalization; keep real owner persistence and failure handling.
      if (composition.oidcTokens) {
        const forIssuer = composition.oidcTokens.forIssuer.bind(composition.oidcTokens);
        composition.oidcTokens.forIssuer = (issuer) => {
          const scope = forIssuer(issuer);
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
      app.route("/", composition.wellKnownRouter);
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
      async function bindLogin(login: URL) {
        const handle = login.searchParams.get("oidcReturn");
        const binding = cookies.get("oidc_interaction_binding");
        const token = cookies.get("global_session");
        if (!handle || !binding || !token) throw new Error("Expected a login request and root session");
        const complete = await oidcLogin.forIssuer(issuer).prepareLogin(handle, binding, token);
        const root = await kernel.run((sessions) => sessions.resolveUserSession(token));
        if (root.status !== "resolved") throw new Error("Expected login session");
        await complete(root.value.userSession.userSessionId);
      }
      return { ...composition, issuer, app, request, authorize, bindLogin };
    }
    assertOpen();
    return {
      ...startIssuer(issuer),
      oidcLogin,
      ...custom,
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
      return {
        ...OidcCodeTokenResponseSchema.parse(await exchanged.json()),
        record,
        target: {
          kind: "clientSession" as const,
          id: record.clientSessionId,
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
      return await f.kernel.run(async (sessions) => {
        const result = await sessions.resolveClientSessionForUse({
          ...(await f.codes.codeBinding(client, code)),
          clientId: client,
        });
        if (result.status !== "resolved") throw new Error("Test target missing");
        return {
          kind: "clientSession" as const,
          id: result.value.clientSession.clientSessionId,
          clientId: client,
          subjectIdentifier: f.subjectIdentifier,
          userSessionId: result.value.userSession.userSessionId,
        };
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
