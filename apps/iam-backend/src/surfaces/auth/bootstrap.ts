import process from "node:process";
import { GenericClientRuntimeDtoSchema, toGenericClientRuntimeDto } from "@backend/directory/domain/client";
import { createAuthUserFacts } from "@backend/directory/user/auth-facts";
import { createSubjectFactsReader, createSubjectFactsRedisCache } from "@backend/documents/core/user";
import { createUserDocumentInvalidation } from "@backend/documents/core/user/producer";
import { createUserDocumentQueryRepository, createUserDocumentQueryService } from "@backend/documents/core/user/query";
import { createSubjectFactsLoggerObservability } from "@backend/documents/core/user/subject-facts";
import { createUserDocumentWriteResources } from "@backend/documents/jobs/documents/user/write-resources";
import {
  createCapClient,
  createCapService,
  createHumanRiskService,
  createImageCaptchaService,
} from "@backend/identity/authentication/human-verification";
import {
  createLoginCredentialParser,
  createLoginWithMobileUseCase,
  createLoginWithOaUseCase,
  createLoginWithPasswordUseCase,
  createLoginWithWechatUseCase,
  createUserSessionAuthenticationAdapter,
  type LoginWithOaDeps,
} from "@backend/identity/authentication/login";
import {
  createSmsChallengeService,
  createSmsClient,
  createSmsSendRateLimit,
  isValidMobileNumber,
} from "@backend/identity/authentication/sms-challenge";
import {
  createWechatClient,
  createWechatQrBindingUseCase,
  createWechatQrCompletionUseCase,
  createWechatQrDesktopStartUseCase,
  createWechatQrMobileUseCase,
  createWechatQrState,
} from "@backend/identity/authentication/wechat-qr";
import { createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import { createClientSecretAuthenticator } from "@backend/identity/client-snapshot/credentials";
import { createGenericClientCache } from "@backend/identity/client-snapshot/generic-cache";
import { createUserPasswordHelper } from "@backend/identity/credentials/password-hasher";
import {
  createBoundRecoveryAccountResolver,
  createRecoveryRateLimit,
  createRequestPasswordResetCodeUseCase,
  createResetPasswordUseCase,
} from "@backend/identity/credentials/recovery";
import { createUserMobileBinding, createUserSelfCommands } from "@backend/identity/credentials/self-commands";
import { createLoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import { createRedisLoginRestrictionStore } from "@backend/identity/login-restriction/redis-login-restriction-store";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
  SubjectAccessOperationDeniedError,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import { createSubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import { createRedisSubjectAccessBarrier } from "@backend/identity/subject-access/redis";
import { createSubjectAccessRuntime } from "@backend/identity/subject-access/session-kernel";
import { createOwnedDatabase, type Database, verifyDatabaseConnection } from "@backend/platform/db";
import { createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import { createClientSnapshotRepository, createGenericClientRepository } from "@backend/platform/db/client-snapshot";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import createApp, { type CreateAppOptions } from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { sensitiveNoStore } from "@backend/platform/http/http";
import {
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_DEFINITION,
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME,
} from "@backend/platform/http/http/custom-sso-delivery.openapi";
import { createPublicAuthenticationHandler } from "@backend/platform/http/middlewares/public-authentication";
import type { PublicBindings } from "@backend/platform/http/types/lib";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { createPasswordHasher } from "@backend/platform/runtime/password-hasher";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { createRuntimeClock, createRuntimeRandom } from "@backend/platform/runtime/runtime-primitives";
import { createSourceUnitOfWork, type SourceTx } from "@backend/platform/unit-of-work";
import { InvalidSsoClientError } from "@backend/protocols/custom-sso/authorization.error";
import { createCustomSsoOperations } from "@backend/protocols/custom-sso/protocol/operations";
import { shouldPreserveCustomSsoSessionCookie } from "@backend/protocols/custom-sso/protocol-validation.error";
import { createRootSessionService } from "@backend/protocols/custom-sso/root-session";
import { createCustomSsoWechatQrContinuation } from "@backend/protocols/custom-sso/wechat-qr";
import { createOidcWechatQrContinuation } from "@backend/protocols/oidc/wechat-qr";
import appConfig from "@backend/surfaces/auth/app.config";
import { type Env, parseAuthApiEnv } from "@backend/surfaces/auth/env";
import { createRootAuthHandlers } from "@backend/surfaces/auth/routes/auth/auth.handlers";
import * as authRoutes from "@backend/surfaces/auth/routes/auth/auth.routes";
import { createImageCaptchaRoutes } from "@backend/surfaces/auth/routes/open/image-captcha.routes";
import { createOpenHandlers } from "@backend/surfaces/auth/routes/open/open.handlers";
import { createOpenRoute } from "@backend/surfaces/auth/routes/open/open.index";
import { createPublicSourceResolver } from "@backend/surfaces/auth/routes/open/public-source";
import { createPublicHandlers } from "@backend/surfaces/auth/routes/public/public.handlers";
import * as accountRoutes from "@backend/surfaces/auth/routes/public/public.routes";
import { createRootSsoHandlers } from "@backend/surfaces/auth/routes/sso/sso.handlers";
import * as ssoRoutes from "@backend/surfaces/auth/routes/sso/sso.routes";
import {
  createWechatQrDesktopRouter,
  createWechatQrMobileRouter,
} from "@backend/surfaces/auth/routes/sso/wechat-qr.http";
import { createWechatQrContinuationHttp } from "@backend/surfaces/auth/routes/sso/wechat-qr-continuation.http";
import { OK, SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import { createPermittedClientSubjectProjectionService } from "@iam/contracts-core/subject-projection";
import { sleep } from "bun";
import type { MiddlewareHandler } from "hono";
import type { Logger } from "pino";
import { getWechatLoginLogPath } from "./routes/sso/wechat-login-log-path";

interface AuthApiOptions {
  env?: Env;
  logger?: Logger;
  integrationFetch?: { wechat?: typeof fetch; sms?: typeof fetch };
}

export async function createAuthApiComposition(options: AuthApiOptions = {}) {
  const env = options.env ?? parseAuthApiEnv();
  const database = createOwnedDatabase(env.databaseUrl);
  const logger =
    options.logger ??
    createLogger({
      nodeEnv: env.nodeEnv,
      logLevel: env.log.level,
      logFormat: env.log.format,
      sourceApp: LoggerSourceApp.AuthApi,
    });
  const redis = createOwnedRedisClient(env.redis);
  const smsChallengeRedis = redis.duplicate({
    // Replaying a mutation can burn an extra attempt or hide a successful activation.
    autoResendUnfulfilledCommands: false,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout: 3_000,
  });
  const userDocuments = createUserDocumentWriteResources({ redis: env.redis, logger });

  async function close() {
    const results = await Promise.allSettled([userDocuments.close(), database.close()]);
    smsChallengeRedis.disconnect();
    redis.disconnect();
    const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (failures.length) throw new AggregateError(failures, "Auth API resource shutdown failed");
  }

  try {
    return {
      env,
      logger,
      runtime: { redis, smsChallengeRedis },
      userDocumentQueue: userDocuments.queue,
      routes: createAuthApiRoutes({
        env,
        db: database.db,
        logger,
        redis,
        smsChallengeRedis,
        userDocumentJobProducer: userDocuments.jobProducer,
        integrationFetch: options.integrationFetch,
      }),
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Auth API startup and shutdown failed");
    }
    throw error;
  }
}

function createAuthApiRoutes(options: {
  env: Env;
  db: Database;
  logger: Logger;
  redis: ReturnType<typeof createOwnedRedisClient>;
  smsChallengeRedis: ReturnType<typeof createOwnedRedisClient>;
  userDocumentJobProducer: ReturnType<typeof createUserDocumentWriteResources>["jobProducer"];
  integrationFetch: AuthApiOptions["integrationFetch"];
}): CreateAppOptions["routes"] {
  const { env, db, logger, redis, smsChallengeRedis, integrationFetch, userDocumentJobProducer } = options;
  const clock = createRuntimeClock();
  const random = createRuntimeRandom();
  const cap = createCapClient({ redis, clock });
  const sms = createSmsClient({
    fetch: integrationFetch?.sms,
    clock,
    config: { smsUrl: env.integrations.sms.url, signatureKey: env.integrations.sms.signatureKey },
  });
  const wechat = createWechatClient({
    fetch: integrationFetch?.wechat,
    redis,
    config: { corpId: env.integrations.wechat.corpId, corpSecret: env.integrations.wechat.corpSecret },
  });
  const auditLogWriter = createAuditLogWriter({ sourceApp: "auth-api", auditRepository: createAuditRepository(db) });
  const uow = createSourceUnitOfWork(db, logger);
  const userRepository = createAuthUserFacts(db);

  function bindUserDocumentInvalidation(tx: SourceTx) {
    return createUserDocumentInvalidation({
      db: tx.db,
      jobProducer: userDocumentJobProducer,
      lifecycle: tx,
      clock,
    });
  }

  const subjectAccess = createRedisSubjectAccessBarrier({ redis, clock, random });
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis,
    ...env.sessionKernel,
    assertOperationActive: (operation) => {
      requireSubjectAccessOperation(operation);
    },
  });
  const subjectAccessLifecycle = createSubjectAccessLifecycle({
    barrier: subjectAccess,
    logger,
    random,
    transitionIntent: createSubjectAccessTransitionRepository(db),
  });
  const { operations, revocation: sessionRevocation } = createSubjectAccessRuntime(kernel, subjectAccess);
  const subjectFacts = createSubjectFactsReader({
    db,
    cache: createSubjectFactsRedisCache(redis),
    observability: createSubjectFactsLoggerObservability(logger),
  });
  const clientService = createGenericClientCache({
    redis,
    schema: GenericClientRuntimeDtoSchema,
    source: createGenericClientRepository(db, toGenericClientRuntimeDto),
  });
  const clientSnapshots = createClientSnapshots({
    redis,
    source: createClientSnapshotRepository(db),
  });
  const credentials = createClientSecretAuthenticator(clientSnapshots.credential);

  const smsChallenge = createSmsChallengeService({
    redis: smsChallengeRedis,
    sender: sms,
    config: env.smsChallenge,
  });

  const humanRiskService = createHumanRiskService({
    redis,
    config: {
      capEnabled: env.cap.enabled,
      windowSeconds: env.humanVerification.windowSeconds,
      loginFailureThreshold: env.humanVerification.loginFailureThreshold,
      lookupThreshold: env.humanVerification.lookupThreshold,
    },
  });

  const imageCaptcha = createImageCaptchaService({
    redis,
    clock,
    enabled: env.cap.enabled && env.humanVerification.imageCaptchaEnabled,
    secret: env.cap.secret,
  });
  const capService = createCapService({
    capClient: cap,
    imageCaptcha,
    redis,
    logger,
    riskService: humanRiskService,
    config: {
      capEnabled: env.cap.enabled,
      siteKey: env.cap.siteKey,
      secret: env.cap.secret,
      challengeTtlMs: env.cap.challengeTtlMs,
      tokenTtlSeconds: env.cap.tokenTtlSeconds,
    },
  });

  const userDocumentQuery = createUserDocumentQueryService({
    documentRepository: createUserDocumentQueryRepository(db),
  });
  const userMobileBinding = createUserMobileBinding({
    isMobileRegisteredByOtherUser: userRepository.isMobileRegisteredByOtherUser,
    smsChallenge,
    checkValidPhoneNumber: isValidMobileNumber,
    redis: smsChallengeRedis,
    auditLogWriter,
  });
  const passwordHelper = createUserPasswordHelper(createPasswordHasher(env.passwordHashRounds));
  const user = createUserSelfCommands({
    userRepository,
    ...userDocumentQuery,
    consumeBindingCode: userMobileBinding.consumeBindingCode,
    passwordHelper,
    revokeUserSessions: ({ reason, onlySubjectAccessTransitionId, subjectIdentifier }) =>
      sessionRevocation.revokeUserSessions({ subjectId: subjectIdentifier }, reason, { onlySubjectAccessTransitionId }),
    runSubjectAccessLifecycle: subjectAccessLifecycle.run,
    recordUserDocumentChange: (tx, change) => bindUserDocumentInvalidation(tx).recordChanges([change]),
    uow,
  });

  const recoveryRateLimit = createRecoveryRateLimit(redis);
  const resolveBoundAccount = createBoundRecoveryAccountResolver(user.getActiveUserByUsername);
  const accountRecovery = {
    requestPasswordResetCode: createRequestPasswordResetCodeUseCase({
      auditLogWriter,
      resolveBoundAccount,
      issueSmsCode: smsChallenge.issue,
    }),
    resetPassword: createResetPasswordUseCase({
      auditLogWriter,
      resolveBoundAccount,
      hashUserPassword: passwordHelper.hashUserPassword,
      reserveSubmission: recoveryRateLimit.reserveSubmission,
      revokeForPasswordReset: sessionRevocation.revokeForPasswordReset,
      logger,
      consumeSmsCode: smsChallenge.consume,
      uow,
    }),
  };

  const loginRestriction = createLoginRestriction({
    clock,
    random,
    store: createRedisLoginRestrictionStore({ redis }),
  });
  const loginCredentialParser = createLoginCredentialParser({ nonceStore: redis, config: env.loginCredential });
  const smsSendRateLimit = createSmsSendRateLimit(smsChallengeRedis);

  const retryAfterSeconds = env.sso.projectionRetryAfterSeconds;
  const projection = createPermittedClientSubjectProjectionService<SubjectAccessOperation>({
    subjectFacts,
    assertPermission: (operation, subjectIdentifier) =>
      requireSubjectAccessOperation(operation).requirePermission(subjectIdentifier),
  });
  const clients = clientSnapshots.client;
  const roots = createRootSessionService({ kernel, clients, projection });
  const applicationSessions = createCustomSsoOperations({
    kernel,
    clients,
    projection,
    credentials,
    redis,
    namespace: env.sessionKernel.namespace,
    tokenTtlSeconds: env.sessionKernel.clientSessionTtlSeconds,
    business: { audit: auditLogWriter, logger },
  });
  const principalSessions = createUserSessionAuthenticationAdapter(kernel, operations);
  const config = { userSessionTtlSeconds: env.sessionKernel.userSessionTtlSeconds };
  const oaCurrentSessions: LoginWithOaDeps["currentSessions"] = {
    resolve: (token) =>
      operations.run(async (operation) => {
        try {
          const { observation } = await roots.forOperation(operation).resolvePermittedRoot(token);
          return {
            subjectIdentifier: observation.userSession.subjectIdentifier,
            remainingSeconds: observation.remainingSeconds,
          };
        } catch (error) {
          if (error instanceof AuthzUnauthorizedError) return null;
          if (error instanceof SubjectAccessOperationDeniedError) {
            if (error.reason === "identity_mismatch") throw new SubjectAccessUnavailableError(error);
            return null;
          }
          throw error;
        }
      }),
    logout: (token) => operations.run(async (operation) => await roots.forOperation(operation).logout(token)),
  };
  const protectedLogin = {
    auditLogWriter,
    humanRisk: humanRiskService,
    humanVerification: capService,
    loginRestriction,
    principalSessions,
    users: user,
  };
  const authentication = {
    loginWithMobile: createLoginWithMobileUseCase({ ...protectedLogin, smsChallenge }),
    loginWithPassword: createLoginWithPasswordUseCase(protectedLogin),
    loginWithOa: createLoginWithOaUseCase({
      auditLogWriter,
      createInvalidClientError: (message) => new InvalidSsoClientError(message),
      clients: clientService,
      currentSessions: oaCurrentSessions,
      clock,
      config: { nodeEnv: env.nodeEnv },
      principalSessions,
      users: user,
    }),
    loginWithWechat: createLoginWithWechatUseCase({
      auditLogWriter,
      cache: {
        del: (key) => redis.del(key),
        get: (key) => redis.get(key),
        set: (key, value, mode, ttlSeconds) => redis.set(key, value, mode, ttlSeconds),
      },
      delay: { wait: sleep },
      principalSessions,
      users: user,
      wechat,
    }),
  };
  const login = createRootAuthHandlers({ authentication, config, loginCredentialParser });
  const callbacks = createRootSsoHandlers({ authentication, config });
  const publicSourceIp = createPublicSourceResolver(env.trustedProxyCidrs);
  const open = createOpenHandlers({
    wechatQrEnabled: env.integrations.wechat.qr.desktop !== null,
    accountRecovery,
    recoveryRateLimit,
    publicSourceIp,
    logger,
    smsCooldownSeconds: env.smsChallenge.cooldownSeconds,
    auditLogWriter,
    clientService,
    humanVerification: capService,
    humanRiskService,
    smsChallenge,
    smsLogin: smsSendRateLimit,
    userService: user,
  });

  const health = createRouter();
  health.get("/health", async (c) => {
    try {
      await redis.ping();
      return c.json({ status: "ok" }, OK);
    } catch {
      return c.json({ status: "unavailable" }, SERVICE_UNAVAILABLE);
    }
  });
  health.get("/ready", async (c) => {
    try {
      await Promise.all([redis.ping(), smsChallengeRedis.ping(), verifyDatabaseConnection(db)]);
      return c.json({ status: "ok" }, OK);
    } catch {
      return c.json({ status: "unavailable" }, SERVICE_UNAVAILABLE);
    }
  });

  const account = createRouter<PublicBindings>();
  account.openAPIRegistry.registerComponent(
    "securitySchemes",
    CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME,
    CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_DEFINITION,
  );
  account.openAPIRegistry.registerComponent("securitySchemes", "IamRootSessionCookie", {
    type: "apiKey",
    in: "cookie",
    name: "global_session",
  });
  account.openAPIRegistry.registerComponent("securitySchemes", "IamRootSessionAuthorization", {
    type: "apiKey",
    in: "header",
    name: "Authorization",
    description: "Opaque IAM root UserSession token without a Bearer prefix.",
  });
  const requireIamRootClient: MiddlewareHandler = async (c, next) => {
    if (c.req.header("Client") !== "iam") {
      throw new AuthzUnauthorizedError("未登录");
    }
    await next();
  };
  account.use("*", sensitiveNoStore);
  account.use(accountRoutes.mobileSet.path, requireIamRootClient);
  account.use(accountRoutes.mobileSendCode.path, requireIamRootClient);
  account.use(
    "*",
    createPublicAuthenticationHandler<unknown>({
      shouldPreserveSessionCookie: shouldPreserveCustomSsoSessionCookie,
      runWithAuthentication: (token, clientCode, deliver) =>
        operations.run(async (operation) => {
          const sessions = clientCode === "iam" ? roots : applicationSessions;
          await deliver(await sessions.forOperation(operation).resolvePublicAuthentication(token, clientCode));
        }),
      runWithCapability: async (_context, _capability, next) => await next(),
      retryAfterSeconds,
    }),
  );
  const accountHandlers = createPublicHandlers({
    userService: user,
    sendBindingCode: userMobileBinding.sendBindingCode,
  });
  account.openapi(accountRoutes.passwordChange, accountHandlers.passwordChange);
  account.openapi(accountRoutes.mobileSet, accountHandlers.mobileSet);
  account.openapi(accountRoutes.mobileSendCode, accountHandlers.mobileSendCode);

  const auth = createRouter()
    .openapi(authRoutes.loginPassword, login.loginPassword)
    .openapi(authRoutes.loginMobile, login.loginMobile)
    .route("/", createOpenRoute(open))
    .route("/", createImageCaptchaRoutes(imageCaptcha))
    .route("/account", account);
  const sso = createRouter()
    .openapi(ssoRoutes.loginOA, callbacks.loginOA)
    .openapi(ssoRoutes.loginWX, callbacks.loginWX);
  const qr = createWechatQrRoutes();
  if (qr?.desktop) auth.route("/wechat-qr", qr.desktop);
  if (qr?.mobile) sso.route("/wechat-qr/mobile", qr.mobile);
  return {
    "./src/routes/health/health.index.ts": { default: health },
    "./src/routes/auth/auth.index.ts": { default: auth },
    "./src/routes/sso/sso.index.ts": { default: sso },
  };

  function createWechatQrRoutes() {
    const { qr, corpId } = env.integrations.wechat;
    if (!qr.desktop && !qr.mobile) return;

    const state = createWechatQrState(redis, env.sessionKernel.namespace);
    const mobile = qr.mobile
      ? createWechatQrMobileRouter(
          createWechatQrMobileUseCase({
            config: { ...qr.mobile, corpId },
            state,
            wechat,
            directory: {
              findRegisteredMember: userRepository.findRegisteredWechatMember,
              findRegisteredExternalIdentity: userRepository.findRegisteredWechatExternalIdentity,
            },
          }),
        )
      : undefined;
    if (!qr.desktop) return { mobile };

    const start = createWechatQrDesktopStartUseCase({
      mobileOrigin: qr.desktop.mobileOrigin,
      state,
    });
    const binding = createWechatQrBindingUseCase({
      state,
      users: userRepository,
      sms: smsChallenge,
      checkSendSource: smsSendRateLimit.checkWechatBindingSource,
      verifyUserPassword: passwordHelper.verifyUserPassword,
      credentials: loginCredentialParser,
      humanVerification: capService,
      humanRisk: humanRiskService,
      loginRestriction,
      auditLogWriter,
      requireAccess: (subjectIdentifier) =>
        operations.run(async (operation) => {
          await operation.acquireForAuthentication(subjectIdentifier);
        }),
      uow,
      bindParticipants: (tx) => ({
        userRepository: createAuthUserFacts(tx.db),
        auditLogWriter: createAuditLogWriter({ sourceApp: "auth-api", auditRepository: createAuditRepository(tx.db) }),
        userDocumentInvalidation: bindUserDocumentInvalidation(tx),
      }),
    });
    const complete = createWechatQrCompletionUseCase({
      state,
      principalSessions,
      auditLogWriter,
      loginRestriction,
      users: user,
    });
    const continuation = {
      redis,
      kernel,
      clients,
    };
    const httpContinuation = createWechatQrContinuationHttp({
      customSso: createCustomSsoWechatQrContinuation({ ...continuation, namespace: env.sessionKernel.namespace }),
      oidc: createOidcWechatQrContinuation({ ...continuation, namespace: env.oidc.namespace }),
      operations,
      oidcIssuer: `${env.sso.origin}/oidc`,
      retryAfterSeconds: env.sso.projectionRetryAfterSeconds,
    });
    return {
      desktop: createWechatQrDesktopRouter({
        ...httpContinuation,
        qr: start,
        state,
        complete,
        binding,
        publicSourceIp,
        ssoOrigin: env.sso.origin,
      }),
      mobile,
    };
  }
}

export async function createAuthApiApp(options: AuthApiOptions = {}) {
  const composition = await createAuthApiComposition(options);
  const app = createApp(appConfig, {
    env: composition.env,
    logger: composition.logger,
    redactLogPath: (path) => (path === "/auth/recovery/password-reset" ? path : getWechatLoginLogPath(path)),
    routes: composition.routes,
    middlewares: {},
  });
  return {
    app,
    close: composition.close,
    port: composition.env.port,
    hostname: composition.env.hostname,
    logger: composition.logger,
  };
}

export type AppType = Awaited<ReturnType<typeof createAuthApiApp>>["app"];

export async function startAuthApi(options: AuthApiOptions & { hostname?: string } = {}) {
  const { app, close, port, hostname, logger } = await createAuthApiApp(options);
  const server = await Promise.resolve()
    .then(() =>
      Bun.serve({
        hostname: options.hostname ?? hostname,
        port,
        fetch: (request, server) => app.fetch(request, { peerIp: server.requestIP(request)?.address }),
      }),
    )
    .catch(async (error: unknown) => {
      try {
        await close();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Auth API listen and cleanup failed");
      }
      throw error;
    });
  const signals = ["SIGINT", "SIGTERM"] as const;
  let receivedSignal!: () => void;
  const stopping = new Promise<void>((resolve) => {
    receivedSignal = resolve;
    for (const signal of signals) process.on(signal, receivedSignal);
  });
  logger.info({ event: "auth.api.started", port: server.port }, `server: ${server.url.href}`);
  await stopping;
  logger.info({ event: "auth.api.stopping" }, "Auth API stopping");

  const drainDeadline = setTimeout(() => void server.stop(true), 5_000);
  try {
    try {
      await server.stop(false);
    } finally {
      clearTimeout(drainDeadline);
      await close();
    }
    logger.info({ event: "auth.api.stopped" }, "Auth API stopped");
  } finally {
    for (const signal of signals) process.off(signal, receivedSignal);
  }
}
