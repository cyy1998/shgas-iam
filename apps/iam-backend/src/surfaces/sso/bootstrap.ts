import { randomUUID } from "node:crypto";
import process from "node:process";
import { createApplicationAdmissionEvaluator } from "@backend/documents/core/user/admission";
import {
  createSubjectFactsLoggerObservability,
  createSubjectFactsReader,
  createSubjectFactsRedisCache,
} from "@backend/documents/core/user/subject-facts";
import { createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import { createClientSecretAuthenticator } from "@backend/identity/client-snapshot/credentials";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessBarrier,
  type createSubjectAccessOperations,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { createRedisSubjectAccessStore } from "@backend/identity/subject-access/redis";
import { createSubjectAccessRuntime } from "@backend/identity/subject-access/session-kernel";
import { createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import { createClientSnapshotRepository } from "@backend/platform/db/client-snapshot";
import { relations } from "@backend/platform/db/relations";
import type { CreateAppOptions } from "@backend/platform/http/core/create-app";
import createApp from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { sensitiveNoStore } from "@backend/platform/http/http";
import {
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_DEFINITION,
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME,
} from "@backend/platform/http/http/custom-sso-delivery.openapi";
import { createPublicAuthenticationHandler } from "@backend/platform/http/middlewares/public-authentication";
import type { PublicBindings } from "@backend/platform/http/types/lib";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import type { CustomSsoClientAuthRateLimiter } from "@backend/protocols/custom-sso/client-auth-rate-limit";
import { createCustomSsoClientAuthRateLimiter } from "@backend/protocols/custom-sso/client-auth-rate-limit";
import type { CustomSsoLoggerPort } from "@backend/protocols/custom-sso/custom-sso.port";
import { createSsoRedirectUrlValidator } from "@backend/protocols/custom-sso/internal/redirect-url.validator";
import type { CustomSsoSubjectDeliveryCapability } from "@backend/protocols/custom-sso/internal/subject-delivery";
import type { CustomSsoAuthorizationOptions } from "@backend/protocols/custom-sso/protocol/authorization";
import { createCustomSsoAuthorization } from "@backend/protocols/custom-sso/protocol/authorization";
import type { CustomSsoOperationsOptions } from "@backend/protocols/custom-sso/protocol/operations";
import { createCustomSsoOperations } from "@backend/protocols/custom-sso/protocol/operations";
import { shouldPreserveCustomSsoSessionCookie } from "@backend/protocols/custom-sso/protocol-validation.error";
import { createRootSessionService } from "@backend/protocols/custom-sso/root-session";
import type { OidcAuthorizationOptions } from "@backend/protocols/oidc/authorization";
import { createOidcAuthorization } from "@backend/protocols/oidc/authorization";
import type { OidcClientAuthRateLimiter } from "@backend/protocols/oidc/client-auth-rate-limit";
import { createOidcClientAuthRateLimiter } from "@backend/protocols/oidc/client-auth-rate-limit";
import { OidcProtocolError, OidcStateUnavailableError } from "@backend/protocols/oidc/errors";
import { createOidcLogout } from "@backend/protocols/oidc/logout";
import type { OidcHintVerificationPort } from "@backend/protocols/oidc/signing";
import { createOidcSigningKeys, OidcSigningKeyConfigurationError } from "@backend/protocols/oidc/signing";
import type { OidcTokenOptions } from "@backend/protocols/oidc/tokens";
import { createOidcTokens } from "@backend/protocols/oidc/tokens";
import { createOidcUserInfo } from "@backend/protocols/oidc/userinfo";
import { createOidcHttpRouter } from "@backend/surfaces/sso/routes/oidc/oidc.http";
import { documentOidcRoutes } from "@backend/surfaces/sso/routes/oidc/oidc.openapi";
import { createAuthorizationHandlers } from "@backend/surfaces/sso/routes/sso/authorization.handlers";
import { createCallbackHandler } from "@backend/surfaces/sso/routes/sso/callback.handler";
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
import { OK, SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import {
  createPermittedClientSubjectProjectionService,
  type SubjectFactsSnapshot,
} from "@iam/contracts-core/subject-projection";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Context } from "hono";
import postgres from "postgres";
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
      sourceApp: LoggerSourceApp.SsoApi,
    });
  const signing = createSsoApiSigning(env.oidc);
  const pg = postgres(env.databaseUrl);
  const db = drizzle({ client: pg, relations });
  const redis = createOwnedRedisClient(env.redis);
  async function close() {
    redis.disconnect();
    await pg.end({ timeout: 5 });
  }

  try {
    const kernel = createSessionKernel<SubjectAccessOperation>({
      redis,
      ...env.sessionKernel,
      assertOperationActive: requireSubjectAccessOperation,
    });
    const { operations } = createSubjectAccessRuntime(
      kernel,
      createSubjectAccessBarrier({
        clock: { nowDate: () => new Date() },
        random: { uuid: randomUUID },
        store: createRedisSubjectAccessStore({ redis }),
      }),
    );
    const subjectFacts = createSubjectFactsReader({
      db,
      cache: createSubjectFactsRedisCache(redis),
      observability: createSubjectFactsLoggerObservability(logger),
    });
    const clientRepository = createClientSnapshotRepository(db);
    const snapshots = createClientSnapshots({ redis, source: clientRepository });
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
      listEnabledSsoRedirectTargets: clientRepository.listEnabledSsoRedirectTargets,
      authorization: {
        ...shared,
        namespace: env.sessionKernel.namespace,
        codeTtlSeconds: env.customSso.authCodeTtlSeconds,
        continuationTtlSeconds: env.customSso.continuationTtlSeconds,
      },
      access: {
        credentials,
        tokenTtlSeconds: env.customSso.tokenTtlSeconds,
        business: { audit, logger },
        managed: { audit, logger },
      },
      endpoints: {
        authorizationEndpoint: env.sso.authorizationEndpoint,
        logoutEndpoint: env.sso.logoutEndpoint,
        thirdPartyOAEndpoint: env.sso.thirdPartyOAEndpoint,
        ssoOrigin: env.sso.origin,
      },
      retryAfterSeconds: env.customSso.projectionRetryAfterSeconds,
      clientAuthRateLimiter: createCustomSsoClientAuthRateLimiter({ redis, namespace: env.sessionKernel.namespace }),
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
      trustProxy: env.oidc.trustProxy,
      clientAuthRateLimiter: createOidcClientAuthRateLimiter({ redis, namespace: env.oidc.namespace }),
      tokens: { credentials, signing, tokenTtlSeconds: env.oidc.tokenTtlSeconds },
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
        await Promise.all([redis.ping(), db.execute(sql`SELECT 1`)]);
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
    return { app, port: env.port, hostname: env.hostname, logger, close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "SSO API startup and cleanup failed");
    }
    throw error;
  }
}

export interface OidcCompositionOptions {
  authorization: OidcAuthorizationOptions;
  tokens?: Pick<OidcTokenOptions, "credentials" | "signing" | "tokenTtlSeconds" | "failureEffectTimeoutMs">;
  logout: { verification: OidcHintVerificationPort; confirmationTtlSeconds: number };
  subjectFacts: OidcTokenOptions["subjectFacts"];
  operations: ReturnType<typeof createSubjectAccessOperations>;
  clientAuthRateLimiter?: OidcClientAuthRateLimiter;
  trustProxy: boolean;
  issuer: string;
  secureCookies: boolean;
  loginEndpoint: string;
  logger: {
    warn: (context: object, message: string) => void;
    error: (context: object, message: string) => void;
  };
}

export function createOidcComposition(options: OidcCompositionOptions) {
  const { authorization, subjectFacts, logger } = options;
  const oidc = createOidcAuthorization(authorization);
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
            revocation: failure.revocation,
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
    "credentials" | "tokenTtlSeconds" | "failureEffectTimeoutMs" | "business" | "managed"
  >;
  subjectFacts: { read: (subjectIdentifier: string) => Promise<SubjectFactsSnapshot | null> };
  operations: ReturnType<typeof createSubjectAccessOperations>;
  logger: Pick<CustomSsoLoggerPort, "warn">;
  loginEndpoint: string;
  retryAfterSeconds: number;
  clientAuthRateLimiter: CustomSsoClientAuthRateLimiter;
  trustProxy: boolean;
  listEnabledSsoRedirectTargets: Parameters<typeof createLogoutHandler>[0]["listEnabledSsoRedirectTargets"];
  endpoints?: SsoEndpointsOptions["config"];
}

export function createCustomSsoComposition(options: CustomSsoCompositionOptions) {
  const { kernel, clients, redis, namespace } = options.authorization;
  const { operations, retryAfterSeconds } = options;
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
      },
      clients,
      redirectUrls,
      listEnabledSsoRedirectTargets: options.listEnabledSsoRedirectTargets,
      logout: (token, allowApplicationToken) =>
        operations.run((operation) => roots.forOperation(operation).logout(token, allowApplicationToken)),
    }),
  );
  if (options.access.managed) {
    router.openapi(routes.callback, createCallbackHandler({ custom: customAccess, operations, retryAfterSeconds }));
  }
  // Protocol authentication and location precede form validation.
  router.openAPIRegistry.registerPath(routes.token);
  router.post(
    routes.token.path,
    sensitiveNoStore,
    createTokenHandler({
      custom: customAccess,
      operations,
      retryAfterSeconds,
      clientAuthRateLimiter: options.clientAuthRateLimiter,
      trustProxy: options.trustProxy,
    }),
  );
  deliveryRouter.openapi(
    routes.authz,
    createLocalSessionAuthzHandler({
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
  const { app, close, logger, port, hostname } = await createSsoApiApp();
  const server = await bind();

  async function bind() {
    try {
      return Bun.serve({ hostname, port, fetch: app.fetch });
    } catch (error) {
      try {
        await close();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "SSO API listen and cleanup failed");
      }
      throw error;
    }
  }

  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    void (async () => {
      try {
        await server.stop(false);
      } finally {
        await close();
      }
    })().then(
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

  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  logger.info({ event: "sso.api.started", port: server.port }, `server: http://localhost:${server.port}`);
}
