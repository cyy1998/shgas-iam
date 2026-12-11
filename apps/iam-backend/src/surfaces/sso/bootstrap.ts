import process from "node:process";
import { createSystemConfigReader } from "@backend/directory/system-config/runtime";
import { createApplicationAdmissionEvaluator } from "@backend/documents/core/user/admission";
import {
  createSubjectFactsLoggerObservability,
  createSubjectFactsReader,
  createSubjectFactsRedisCache,
} from "@backend/documents/core/user/subject-facts";
import { createClientSecretAuthenticator, createClientSnapshotRuntime } from "@backend/identity/client-snapshot";
import {
  type createSubjectAccessOperations,
  createSubjectAccessSessionStack,
  requireSubjectAccessOperation,
  SubjectAccessDisabledError,
  type SubjectAccessOperation,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import { createDatabasePool, verifyDatabaseConnection } from "@backend/platform/db";
import { createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import type { CreateAppOptions } from "@backend/platform/http/core/create-app";
import createApp from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { sensitiveNoStore } from "@backend/platform/http/http";
import {
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_DEFINITION,
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME,
} from "@backend/platform/http/http/custom-sso-delivery.openapi";
import { createPublicAuthenticationHandler } from "@backend/platform/http/middlewares/public-authentication";
import { runWithCleanupOnError, serveHttpServer } from "@backend/platform/http/server-lifecycle";
import type { PublicBindings } from "@backend/platform/http/types/lib";
import { CustomError } from "@backend/platform/runtime/errors";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import type {
  CustomSsoAuthorizationOptions,
  CustomSsoClientAuthRateLimiter,
  CustomSsoOperationsOptions,
  CustomSsoRefreshFailure,
  CustomSsoSubjectDeliveryCapability,
} from "@backend/protocols/custom-sso/sso";
import {
  CustomSsoStateUnavailableError,
  createCustomSsoAuthorization,
  createCustomSsoClientAuthRateLimiter,
  createCustomSsoOperations,
  createRootSessionService,
  createSsoRedirectUrlValidator,
  shouldPreserveCustomSsoSessionCookie,
} from "@backend/protocols/custom-sso/sso";
import type {
  OidcAuthorizationOptions,
  OidcClientAuthRateLimiter,
  OidcHintVerificationPort,
  OidcTokenOptions,
} from "@backend/protocols/oidc/sso";
import {
  createOidcAuthorization,
  createOidcClientAuthRateLimiter,
  createOidcLogout,
  createOidcSigningKeys,
  createOidcTokens,
  createOidcUserInfo,
  OidcProtocolError,
  OidcSigningKeyConfigurationError,
  OidcStateUnavailableError,
} from "@backend/protocols/oidc/sso";
import { createOidcHttpRouter } from "@backend/surfaces/sso/routes/oidc/oidc.http";
import { documentOidcRoutes } from "@backend/surfaces/sso/routes/oidc/oidc.openapi";
import { createAuthorizationHandlers } from "@backend/surfaces/sso/routes/sso/authorization.handlers";
import { createCustomSsoSubjectDeliveryRequestScope } from "@backend/surfaces/sso/routes/sso/custom-sso-subject-delivery-request-scope";
import {
  createLocalSessionAuthzHandler,
  createSubjectDeliveryHandler,
} from "@backend/surfaces/sso/routes/sso/delivery.handlers";
import {
  createLogoutHandler,
  createSsoEndpointsHandler,
  type SsoEndpointsOptions,
} from "@backend/surfaces/sso/routes/sso/sso.handlers";
import * as routes from "@backend/surfaces/sso/routes/sso/sso.routes";
import { CUSTOM_SSO_BASIC_SECURITY_SCHEME } from "@backend/surfaces/sso/routes/sso/sso.security";
import { createTokenHandler } from "@backend/surfaces/sso/routes/sso/token.handler";
import { registerTokenRefreshRoute } from "@backend/surfaces/sso/routes/sso/token-refresh.handler";
import { OK, SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import {
  createPermittedClientSubjectProjectionService,
  type SubjectFactsSnapshot,
} from "@iam/contracts-core/subject-projection";
import type { Context } from "hono";
import appConfig from "./app.config";
import { type Env, parseSsoApiEnv } from "./env";
import { redactRetiredLoginPath } from "./routes/retired-login-path";

function createSsoApiSigning(config: Env["oidc"]) {
  try {
    return createOidcSigningKeys(config);
  } catch (error) {
    if (!(error instanceof OidcSigningKeyConfigurationError)) throw error;
    const variable =
      error.slot === "current" ? "IAM_SSO_API_OIDC_CURRENT_JWK_JSON" : "IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON";
    throw new Error(`Invalid SSO API configuration: ${variable} ${error.message}`);
  }
}

export async function createSsoApiApp(options: { env?: Env; logger?: ReturnType<typeof createLogger> } = {}) {
  const env = options.env ?? parseSsoApiEnv();
  const logger =
    options.logger ??
    createLogger({
      nodeEnv: env.nodeEnv,
      logLevel: env.log.level,
      logFormat: env.log.format,
      extraRedactPaths: env.log.extraRedactPaths,
      sourceApp: LoggerSourceApp.SsoApi,
    });
  const signing = createSsoApiSigning(env.oidc);
  const ownedDb = createDatabasePool(env.databaseUrl, env.dbPool, "iam-sso-api");
  const db = ownedDb.db;
  const redis = createOwnedRedisClient(env.redis);
  async function close() {
    redis.disconnect();
    await ownedDb.close(5);
  }

  return runWithCleanupOnError(createApplication, close, "SSO API startup and cleanup failed");

  function createApplication() {
    const systemConfig = createSystemConfigReader({ db, redis, logger });
    const { kernel, operations } = createSubjectAccessSessionStack({
      db,
      redis,
      logger,
      ttlSeconds: env.subjectAccessCacheTtlSeconds,
      sessionKernel: { ...env.sessionKernel, readSessionTtls: () => systemConfig.readSection("session") },
    });
    const subjectFacts = createSubjectFactsReader({
      db,
      cache: createSubjectFactsRedisCache(redis, undefined, env.subjectFactsCacheTtlSeconds),
      observability: createSubjectFactsLoggerObservability(logger),
    });
    const snapshots = createClientSnapshotRuntime({ db, redis, ttlSeconds: env.clientCacheTtlSeconds });
    const credentials = createClientSecretAuthenticator(snapshots.credential);
    const admission = createApplicationAdmissionEvaluator(db);
    const audit = createAuditLogWriter({ sourceApp: "sso-api", auditRepository: createAuditRepository(db) });

    const shared = { kernel, clients: snapshots.client, admission, redis };
    const transport = {
      operations,
      subjectFacts,
      logger,
      loginEndpoint: env.sso.loginEndpoint,
    };
    const customSso = createCustomSsoComposition({
      ...transport,
      listEnabledSsoRedirectTargets: snapshots.listEnabledSsoRedirectTargets,
      authorization: {
        ...shared,
        namespace: env.sessionKernel.namespace,
        codeTtlSeconds: env.customSso.authCodeTtlSeconds,
        continuationTtlSeconds: env.customSso.continuationTtlSeconds,
      },
      access: {
        credentials,
        tokenTtlSeconds: env.customSso.tokenTtlSeconds,
        refreshAccessTokenTtlSeconds: env.customSso.refreshAccessTokenTtlSeconds,
        refreshTokenTtlSeconds: env.customSso.refreshTokenTtlSeconds,
        refreshTokenGraceWindowMs: env.customSso.refreshTokenGraceWindowMs,
        failureEffectTimeoutMs: env.failureEffectTimeoutMs,
        business: { audit, logger },
      },
      endpoints: {
        authorizationEndpoint: env.sso.authorizationEndpoint,
        tokenRefreshEndpoint: env.sso.tokenRefreshEndpoint,
        logoutEndpoint: env.sso.logoutEndpoint,
        thirdPartyOAEndpoint: env.sso.thirdPartyOAEndpoint,
        ssoOrigin: env.sso.origin,
      },
      retryAfterSeconds: env.customSso.projectionRetryAfterSeconds,
      cookieSecure: env.sso.cookieSecure,
      clientAuthRateLimiter: createCustomSsoClientAuthRateLimiter({
        redis,
        namespace: env.sessionKernel.namespace,
        ...env.clientAuthRateLimit,
      }),
      trustProxy: env.oidc.trustProxy,
    });
    const oidc = createOidcComposition({
      ...transport,
      authorization: {
        ...shared,
        namespace: env.oidc.namespace,
        codeTtlSeconds: env.oidc.authorizationCodeTtlSeconds,
        continuationTtlSeconds: env.oidc.continuationTtlSeconds,
      },
      issuer: `${env.sso.origin}/oidc`,
      secureCookies: env.oidc.cookieSecure,
      rootSessionCookieSecure: env.sso.cookieSecure,
      retryAfterSeconds: env.customSso.projectionRetryAfterSeconds,
      trustProxy: env.oidc.trustProxy,
      clientAuthRateLimiter: createOidcClientAuthRateLimiter({
        redis,
        namespace: env.oidc.namespace,
        ...env.clientAuthRateLimit,
      }),
      tokens: {
        credentials,
        signing,
        tokenTtlSeconds: env.oidc.tokenTtlSeconds,
        refreshAccessTokenTtlSeconds: env.oidc.refreshAccessTokenTtlSeconds,
        refreshTokenTtlSeconds: env.oidc.refreshTokenTtlSeconds,
        refreshTokenGraceWindowMs: env.oidc.refreshTokenGraceWindowMs,
        failureEffectTimeoutMs: env.failureEffectTimeoutMs,
      },
      logout: { verification: signing, confirmationTtlSeconds: env.oidc.logoutConfirmationTtlSeconds },
    });

    const health = createRouter();
    const redisHealth = async (c: Context) => {
      try {
        await redis.ping();
        return c.json({ status: "ok" }, OK);
      } catch {
        return c.json({ status: "unavailable" }, SERVICE_UNAVAILABLE);
      }
    };
    health.get("/health", redisHealth);
    health.get("/oidc/health", redisHealth);
    health.get("/ready", async (c) => {
      try {
        await Promise.all([redis.ping(), verifyDatabaseConnection(db)]);
        return c.json({ status: "ok" }, OK);
      } catch {
        return c.json({ status: "unavailable" }, SERVICE_UNAVAILABLE);
      }
    });
    const routes: CreateAppOptions["routes"] = {
      "./src/routes/health/health.index.ts": { default: health },
      "./src/routes/sso/sso.index.ts": { default: customSso.router },
      "./src/routes/oidc/oidc.index.ts": { default: oidc.router },
    };
    const app = createApp(appConfig, { env, logger, routes, middlewares: {}, redactLogPath: redactRetiredLoginPath });
    return { app, port: env.port, hostname: env.hostname, logger, close, env };
  }
}

export interface OidcCompositionOptions {
  authorization: OidcAuthorizationOptions;
  tokens?: Pick<
    OidcTokenOptions,
    | "credentials"
    | "signing"
    | "tokenTtlSeconds"
    | "refreshAccessTokenTtlSeconds"
    | "refreshTokenTtlSeconds"
    | "refreshTokenGraceWindowMs"
    | "failureEffectTimeoutMs"
  >;
  logout: { verification: OidcHintVerificationPort; confirmationTtlSeconds: number };
  subjectFacts: OidcTokenOptions["subjectFacts"];
  operations: ReturnType<typeof createSubjectAccessOperations>;
  clientAuthRateLimiter?: OidcClientAuthRateLimiter;
  trustProxy: boolean;
  issuer: string;
  secureCookies: boolean;
  rootSessionCookieSecure?: boolean;
  retryAfterSeconds?: number;
  loginEndpoint: string;
  logger: {
    warn: (context: object, message: string) => void;
    error: (context: object, message: string) => void;
  };
}

export function createOidcComposition(options: OidcCompositionOptions) {
  const { authorization, subjectFacts, logger } = options;
  const oidc = createOidcAuthorization({
    ...authorization,
    hintVerification: authorization.hintVerification ?? options.logout.verification,
  });
  const oidcTokens = options.tokens && createOidcTokens({ ...authorization, ...options.tokens, subjectFacts });
  const oidcLogout = createOidcLogout({ ...authorization, ...options.logout });
  const router = createRouter();
  router.route(
    "/",
    createOidcHttpRouter({
      authorization: oidc,
      tokens: oidcTokens,
      logout: oidcLogout,
      userInfo: oidcTokens && createOidcUserInfo({ tokens: oidcTokens, subjectFacts }),
      operations: options.operations,
      trustProxy: options.trustProxy,
      clientAuthRateLimiter: options.clientAuthRateLimiter,
      issuer: options.issuer,
      secureCookies: options.secureCookies,
      rootSessionCookieSecure: options.rootSessionCookieSecure,
      retryAfterSeconds: options.retryAfterSeconds,
      loginEndpoint: options.loginEndpoint,
      reportProtocolFailure: (failure) =>
        logger[failure.outcome === "unavailable" ? "error" : "warn"](
          { event: failure.outcome === "unavailable" ? "oidc_server_error" : "oidc_protocol_error", ...failure },
          "OIDC request failed",
        ),
      reportAdmissionDenied: (clientCode, request) =>
        logger.warn(
          { ...request, event: "application.admission.denied", outcome: "no-match", protocol: "oidc", clientCode },
          "Application admission denied",
        ),
      reportLogoutEffect: (effect, request) =>
        logger.warn(
          {
            ...request,
            event: "oidc_logout_effect",
            choice: "choice" in effect ? effect.choice : "confirm",
            revocation: effect.revocation,
          },
          "OIDC logout effect",
        ),
      reportExchangeFailure: (failure, request) =>
        logger.warn(
          {
            ...request,
            event: "oidc_exchange_failed",
            consumption: failure.consumption,
            failure:
              failure.failure instanceof OidcProtocolError
                ? failure.failure.errorCode
                : failure.failure instanceof OidcStateUnavailableError
                  ? `state_${failure.failure.outcome}`
                  : "unavailable",
            effect: failure.effect,
          },
          "OIDC exchange failure effect",
        ),
    }),
  );
  documentOidcRoutes(router, Boolean(oidcTokens));
  return { router, oidc, oidcTokens, oidcLogout };
}

export interface CustomSsoCompositionOptions {
  authorization: Omit<CustomSsoAuthorizationOptions, "redirectUrls">;
  access: Pick<
    CustomSsoOperationsOptions,
    | "credentials"
    | "tokenTtlSeconds"
    | "refreshAccessTokenTtlSeconds"
    | "refreshTokenTtlSeconds"
    | "refreshTokenGraceWindowMs"
    | "failureEffectTimeoutMs"
    | "business"
  >;
  subjectFacts: { read: (subjectIdentifier: string) => Promise<SubjectFactsSnapshot | null> };
  operations: ReturnType<typeof createSubjectAccessOperations>;
  logger: { warn: (fields: Record<string, unknown>, message: string) => void };
  loginEndpoint: string;
  retryAfterSeconds: number;
  cookieSecure?: boolean;
  clientAuthRateLimiter: CustomSsoClientAuthRateLimiter;
  trustProxy: boolean;
  listEnabledSsoRedirectTargets: Parameters<typeof createLogoutHandler>[0]["listEnabledSsoRedirectTargets"];
  endpoints?: SsoEndpointsOptions["config"];
}

export function createCustomSsoComposition(options: CustomSsoCompositionOptions) {
  const { kernel, clients, redis, namespace } = options.authorization;
  const { operations, retryAfterSeconds, cookieSecure = false } = options;
  const projection = createPermittedClientSubjectProjectionService<SubjectAccessOperation>({
    subjectFacts: options.subjectFacts,
    assertPermission: (operation, subjectIdentifier) =>
      requireSubjectAccessOperation(operation).requirePermission(subjectIdentifier),
  });
  const redirectUrls = createSsoRedirectUrlValidator({ logger: options.logger });
  const customSso = createCustomSsoAuthorization({ ...options.authorization, redirectUrls });
  const customAccess = createCustomSsoOperations({
    ...options.access,
    redis,
    namespace,
    kernel,
    clients,
    projection,
  });
  const roots = createRootSessionService({
    logoutApplicationToken: (token, operation) => customAccess.forOperation(operation).logout(token),
    kernel,
    clients,
    projection,
  });
  const router = createRouter();
  const deliveryRouter = createRouter<PublicBindings>();
  router.openAPIRegistry.registerComponent(
    "securitySchemes",
    CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME,
    CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_DEFINITION,
  );
  router.openAPIRegistry.registerComponent("securitySchemes", CUSTOM_SSO_BASIC_SECURITY_SCHEME, {
    type: "http",
    scheme: "basic",
    description: "Basic username is the UTF-8 percent-encoded Client Code; password is the Custom SSO Client Secret.",
  });
  if (options.endpoints) {
    router.openapi(routes.endpointsConfiguration, createSsoEndpointsHandler({ config: options.endpoints }));
  }
  const handlers = createAuthorizationHandlers({
    authorization: customSso,
    operations,
    logger: options.logger,
    loginEndpoint: options.loginEndpoint,
    cookieSecure,
    retryAfterSeconds,
  });
  router.openapi(routes.authorize, handlers.authorize);
  router.openapi(routes.loginGuard, handlers.loginGuard);
  router.openapi(routes.resume, handlers.resume);
  router.openapi(
    routes.logout,
    createLogoutHandler({
      config: {
        loginEndpoint: options.loginEndpoint,
        projectionRetryAfterSeconds: retryAfterSeconds,
        managedOrigins: options.endpoints ? [options.endpoints.ssoOrigin] : [],
        cookieSecure,
      },
      clients,
      redirectUrls,
      listEnabledSsoRedirectTargets: options.listEnabledSsoRedirectTargets,
      logout: (token, allowApplicationToken) =>
        operations.run((operation) => roots.forOperation(operation).logout(token, allowApplicationToken)),
    }),
  );
  // Protocol authentication and location precede form validation.
  router.openAPIRegistry.registerPath(routes.token);
  const tokenRoutes = {
    custom: customAccess,
    operations,
    retryAfterSeconds,
    clientAuthRateLimiter: options.clientAuthRateLimiter,
    trustProxy: options.trustProxy,
  };
  router.post(
    routes.token.path,
    sensitiveNoStore,
    createTokenHandler({
      ...tokenRoutes,
      reportExchangeFailure: ({ consumption, failure, effect }, request) =>
        options.logger.warn(
          {
            ...request,
            event: "custom_sso_exchange_failed",
            consumption,
            failure:
              failure instanceof CustomError ||
              failure instanceof SubjectAccessDisabledError ||
              failure instanceof SubjectAccessUnavailableError
                ? failure.code
                : failure instanceof CustomSsoStateUnavailableError
                  ? `state_${failure.outcome}`
                  : "unavailable",
            effect,
          },
          "Custom SSO exchange failure effect",
        ),
    }),
  );
  registerTokenRefreshRoute(router, {
    ...tokenRoutes,
    reportRefreshFailure: ({ outcome, failure, effect }: CustomSsoRefreshFailure, request) =>
      options.logger.warn(
        {
          ...request,
          event: "custom_sso_refresh_failed",
          outcome,
          failure:
            failure instanceof CustomError ||
            failure instanceof SubjectAccessDisabledError ||
            failure instanceof SubjectAccessUnavailableError
              ? failure.code
              : failure instanceof CustomSsoStateUnavailableError
                ? `state_${failure.outcome}`
                : "unavailable",
          effect:
            effect.kind === "client_session_revoked" ? { kind: effect.kind, status: effect.revocation.status } : effect,
        },
        "Custom SSO refresh failure effect",
      ),
  });
  deliveryRouter.openapi(
    routes.authz,
    createLocalSessionAuthzHandler({
      cookieSecure,
      retryAfterSeconds,
      authorizeLocalSession: (token, client) =>
        operations.run((operation) => customAccess.forOperation(operation).authorizeLocalSession(token, client)),
    }),
  );
  const delivery = createCustomSsoSubjectDeliveryRequestScope();
  deliveryRouter.use(
    routes.userInfo.path,
    sensitiveNoStore,
    createPublicAuthenticationHandler<CustomSsoSubjectDeliveryCapability>({
      shouldPreserveSessionCookie: shouldPreserveCustomSsoSessionCookie,
      runWithAuthentication: (token, clientCode, deliver) =>
        operations.run(async (operation) => {
          const session = clientCode === "iam" ? roots : customAccess;
          const resolved = await session.forOperation(operation).resolvePublicAuthentication(token, clientCode);
          await deliver(resolved);
        }),
      runWithCapability: delivery.runWithCapability,
      cookieSecure,
      retryAfterSeconds,
    }),
  );
  deliveryRouter.openapi(
    routes.userInfo,
    createSubjectDeliveryHandler({
      resolveUserInfoForRequest: delivery.resolveUserInfoForRequest,
      retryAfterSeconds,
    }),
  );
  router.route("/", deliveryRouter);
  return { router, customSso, customAccess, roots };
}

export async function startSsoApi() {
  const { app, close, logger, port, hostname, env } = await createSsoApiApp();
  const { stopped } = await serveHttpServer({
    drainTimeoutMs: env.http.drainTimeoutMs,
    transport: env.http,
    listen: { hostname, port, fetch: app.fetch },
    close,
    listenFailureMessage: "SSO API listen and cleanup failed",
    oncePerSignal: true,
    onStarted: (server) =>
      logger.info({ event: "sso.api.started", port: server.port }, `server: http://localhost:${server.port}`),
  });
  void stopped.then(
    () => {
      logger.info({ event: "sso.api.stopped" }, "SSO API stopped");
      process.exit(0);
    },
    () => {
      logger.error({ event: "sso.api.shutdown_failed" }, "SSO API shutdown failed");
      process.exit(1);
    },
  );
}
