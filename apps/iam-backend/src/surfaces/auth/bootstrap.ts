import { createSystemConfigReader } from "@backend/directory/system-config/runtime";
import { createAuthUserFacts } from "@backend/directory/user/auth-facts";
import { createUserLoginQuery } from "@backend/documents/core/user/login-query";
import {
  createUserDocumentRecorder,
  createUserDocumentWriteResources,
  type UserDocumentJobProducer,
} from "@backend/documents/jobs/documents/user/write-resources";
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
import { createClientSnapshotRuntime, createGenericClientRuntime } from "@backend/identity/client-snapshot";
import {
  createBoundRecoveryAccountResolver,
  createRecoveryRateLimit,
  createRequestPasswordResetCodeUseCase,
  createResetPasswordUseCase,
  createUserMobileBinding,
  createUserPasswordHelper,
  createUserSelfCommands,
} from "@backend/identity/credentials";
import { createLoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import { createRedisLoginRestrictionStore } from "@backend/identity/login-restriction/redis-login-restriction-store";
import { createIamRootSessionService, createSubjectAccessSessionStack } from "@backend/identity/subject-access";
import { createDatabasePool, type Database, verifyDatabaseConnection } from "@backend/platform/db";
import { createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import createApp, { type CreateAppOptions } from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { sensitiveNoStore } from "@backend/platform/http/http";
import {
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_DEFINITION,
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME,
} from "@backend/platform/http/http/custom-sso-delivery.openapi";
import { createPublicAuthenticationHandler } from "@backend/platform/http/middlewares/public-authentication";
import { runWithCleanupOnError, serveHttpServer } from "@backend/platform/http/server-lifecycle";
import type { PublicBindings } from "@backend/platform/http/types/lib";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { createPasswordHasher } from "@backend/platform/runtime/password-hasher";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { createRuntimeClock, createRuntimeRandom } from "@backend/platform/runtime/runtime-primitives";
import { createSourceUnitOfWork } from "@backend/platform/unit-of-work";
import {
  createCustomSsoPublicTokenAuthenticator,
  createCustomSsoWechatQrContinuation,
  InvalidSsoClientError,
  shouldPreserveCustomSsoSessionCookie,
} from "@backend/protocols/custom-sso/auth";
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
  const database = createDatabasePool(env.databaseUrl, env.dbPool, "iam-auth-api");
  const logger =
    options.logger ??
    createLogger({
      nodeEnv: env.nodeEnv,
      logLevel: env.log.level,
      logFormat: env.log.format,
      extraRedactPaths: env.log.extraRedactPaths,
      sourceApp: LoggerSourceApp.AuthApi,
    });
  const redis = createOwnedRedisClient(env.redis);
  const smsChallengeRedis = redis.duplicate({
    // Replaying a mutation can burn an extra attempt or hide a successful activation.
    autoResendUnfulfilledCommands: false,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
  });
  const userDocuments = createUserDocumentWriteResources({ redis: env.redis, logger });

  async function close() {
    const results = await Promise.allSettled([userDocuments.close(), database.close()]);
    smsChallengeRedis.disconnect();
    redis.disconnect();
    const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (failures.length) throw new AggregateError(failures, "Auth API resource shutdown failed");
  }

  return runWithCleanupOnError(compose, close, "Auth API startup and shutdown failed");

  function compose() {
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
  }
}

function createAuthApiRoutes(options: {
  env: Env;
  db: Database;
  logger: Logger;
  redis: ReturnType<typeof createOwnedRedisClient>;
  smsChallengeRedis: ReturnType<typeof createOwnedRedisClient>;
  userDocumentJobProducer: UserDocumentJobProducer;
  integrationFetch: AuthApiOptions["integrationFetch"];
}): CreateAppOptions["routes"] {
  const { env, db, logger, redis, smsChallengeRedis, integrationFetch, userDocumentJobProducer } = options;
  const clock = createRuntimeClock();
  const random = createRuntimeRandom();
  const systemConfig = createSystemConfigReader({ db, redis, logger });
  const readSessionTtls = () => systemConfig.readSection("session");
  const readSmsPolicy = () => systemConfig.readSection("sms_challenge");
  const readHumanVerification = () => systemConfig.readSection("human_verification");
  const cap = createCapClient({ redis, clock });
  const { sms: smsConfig, wechat: wechatConfig } = env.integrations;
  const sms = createSmsClient({
    fetch: integrationFetch?.sms,
    clock,
    config: {
      smsUrl: smsConfig.url,
      signatureKey: smsConfig.signatureKey,
      origin: smsConfig.origin,
      timeoutMs: smsConfig.timeoutMs,
      successCode: smsConfig.successCode,
    },
  });
  const wechat = createWechatClient({
    fetch: integrationFetch?.wechat,
    redis,
    config: {
      corpId: wechatConfig.corpId,
      corpSecret: wechatConfig.corpSecret,
      apiBaseUrl: wechatConfig.apiBaseUrl,
      timeoutMs: wechatConfig.timeoutMs,
    },
  });
  const auditLogWriter = createAuditLogWriter({ sourceApp: "auth-api", auditRepository: createAuditRepository(db) });
  const uow = createSourceUnitOfWork(db, logger);
  const userRepository = createAuthUserFacts(db);

  const recordUserDocumentChanges = createUserDocumentRecorder({ jobProducer: userDocumentJobProducer, clock });

  const {
    store: subjectAccess,
    kernel,
    operations,
    revocation: sessionRevocation,
  } = createSubjectAccessSessionStack({
    db,
    redis,
    logger,
    ttlSeconds: env.subjectAccessCacheTtlSeconds,
    sessionKernel: { ...env.sessionKernel, readSessionTtls },
  });
  const clientService = createGenericClientRuntime({ db, redis, ttlSeconds: env.clientCacheTtlSeconds });
  const clientSnapshots = createClientSnapshotRuntime({ db, redis, ttlSeconds: env.clientCacheTtlSeconds });

  const smsChallenge = createSmsChallengeService({
    redis: smsChallengeRedis,
    sender: sms,
    config: env.smsChallenge,
    readPolicy: readSmsPolicy,
  });

  const humanRiskService = createHumanRiskService({
    redis,
    readConfig: readHumanVerification,
  });

  const imageCaptcha = createImageCaptchaService({
    redis,
    clock,
    readConfig: readHumanVerification,
    secret: env.cap.secret,
    ...env.imageCaptcha,
  });
  const capService = createCapService({
    capClient: cap,
    imageCaptcha,
    redis,
    logger,
    riskService: humanRiskService,
    config: env.cap,
    readConfig: readHumanVerification,
  });

  const userDocumentQuery = createUserLoginQuery(db);
  const userMobileBinding = createUserMobileBinding({
    isMobileRegisteredByOtherUser: userRepository.isMobileRegisteredByOtherUser,
    smsChallenge,
    checkValidPhoneNumber: isValidMobileNumber,
    redis: smsChallengeRedis,
    auditLogWriter,
  });
  const passwordHelper = createUserPasswordHelper(createPasswordHasher(env.passwordHashRounds));
  const user = createUserSelfCommands({
    auditLogWriter,
    userRepository,
    ...userDocumentQuery,
    consumeBindingCode: userMobileBinding.consumeBindingCode,
    passwordHelper,
    revokeUserSessions: ({ reason, subjectIdentifier, onlyBeforeAccessVersion }) =>
      sessionRevocation.revokeUserSessions(
        { subjectId: subjectIdentifier },
        reason,
        onlyBeforeAccessVersion === undefined ? undefined : { onlyBeforeAccessVersion },
      ),
    invalidateSubjectAccess: subjectAccess.invalidate,
    recordUserDocumentChange: (tx, change) => recordUserDocumentChanges(tx, [change]),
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
      invalidateSubjectAccess: subjectAccess.invalidate,
      revokeForPasswordReset: sessionRevocation.revokeForPasswordReset,
      logger,
      consumeSmsCode: smsChallenge.consume,
      uow,
    }),
  };

  const loginRestriction = createLoginRestriction({
    clock,
    random,
    readConfig: () => systemConfig.readSection("login_restriction"),
    store: createRedisLoginRestrictionStore({ redis }),
  });
  const loginCredentialParser = createLoginCredentialParser({ nonceStore: redis, config: env.loginCredential });
  const smsSendRateLimit = createSmsSendRateLimit(smsChallengeRedis, async () => {
    const { sendIpRateLimit, sendIpWindowMs } = await readSmsPolicy();
    return { limit: sendIpRateLimit, windowMs: sendIpWindowMs };
  });

  const retryAfterSeconds = env.sso.projectionRetryAfterSeconds;
  const clients = clientSnapshots.client;
  const iamRoots = createIamRootSessionService({ kernel, clients });
  const customSsoTokens = createCustomSsoPublicTokenAuthenticator({
    kernel,
    clients,
    redis,
    namespace: env.sessionKernel.namespace,
  });
  const principalSessions = createUserSessionAuthenticationAdapter(kernel, operations);
  const config = {
    readSessionTtls,
    cookieSecure: env.sso.cookieSecure,
  };
  const oaCurrentSessions: LoginWithOaDeps["currentSessions"] = {
    resolve: (token) =>
      operations.run(async (operation) => {
        const observation = await iamRoots.forOperation(operation).resolveOptionalPermittedRoot(token);
        if (!observation) return null;
        return {
          subjectIdentifier: observation.userSession.subjectIdentifier,
          remainingSeconds: observation.remainingSeconds,
        };
      }),
    logout: (token) => operations.run((operation) => iamRoots.forOperation(operation).logout(token)),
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
    loginWithPassword: createLoginWithPasswordUseCase({
      ...protectedLogin,
      verifyUserPassword: passwordHelper.verifyUserPassword,
      users: {
        getActiveUserByUsername: userRepository.getPasswordLoginUser,
        getActivePasswordHashByUserId: userRepository.getActivePasswordHashByUserId,
        getLoginProfileById: user.getLoginProfileById,
      },
    }),
    loginWithOa: createLoginWithOaUseCase({
      auditLogWriter,
      createInvalidClientError: (message) => new InvalidSsoClientError(message),
      clients: clientService,
      currentSessions: oaCurrentSessions,
      clock,
      config: { nodeEnv: env.nodeEnv, maxSkewMs: env.oaLoginMaxSkewMs },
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
    readSmsPolicy,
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
    createPublicAuthenticationHandler<undefined>({
      shouldPreserveSessionCookie: shouldPreserveCustomSsoSessionCookie,
      runWithAuthentication: (token, clientCode, deliver) =>
        operations.run(async (operation) => {
          if (clientCode !== "iam") {
            await deliver(await customSsoTokens.forOperation(operation).authenticatePublicToken(token, clientCode));
            return;
          }
          const { observation } = await iamRoots.forOperation(operation).authenticateRoot(token);
          await deliver({
            authenticationContext: {
              subjectIdentifier: observation.userSession.subjectIdentifier,
              authenticatedClientCode: clientCode,
            },
            subjectDeliveryCapability: undefined,
          });
        }),
      runWithCapability: async (_context, _capability, next) => await next(),
      cookieSecure: env.sso.cookieSecure,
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
    const { qr, corpId, oauthAuthorizeUrl } = wechatConfig;
    if (!qr.desktop && !qr.mobile) return;

    const state = createWechatQrState(redis, env.sessionKernel.namespace, env.wechatQrTtlSeconds);
    const mobile = qr.mobile
      ? createWechatQrMobileRouter(
          createWechatQrMobileUseCase({
            config: { ...qr.mobile, corpId, oauthAuthorizeUrl },
            state,
            wechat,
            directory: {
              findRegisteredMember: userRepository.findRegisteredWechatMember,
              findRegisteredExternalIdentity: userRepository.findRegisteredWechatExternalIdentity,
            },
          }),
          env.sso.brandName,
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
          await operation.acquireForLogin(subjectIdentifier);
        }),
      uow,
      bindParticipants: (tx) => ({
        userRepository: createAuthUserFacts(tx.db),
        auditLogWriter: createAuditLogWriter({ sourceApp: "auth-api", auditRepository: createAuditRepository(tx.db) }),
        userDocumentInvalidation: {
          recordChanges: (changes) => recordUserDocumentChanges(tx, changes),
        },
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
        cookieSecure: env.sso.cookieSecure,
      }),
      mobile,
    };
  }
}

export async function createAuthApiApp(options: AuthApiOptions = {}) {
  const composition = await createAuthApiComposition(options);
  return runWithCleanupOnError(
    () => {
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
        env: composition.env,
        port: composition.env.port,
        hostname: composition.env.hostname,
        logger: composition.logger,
      };
    },
    composition.close,
    "Auth API app initialization and cleanup failed",
  );
}

export type AppType = Awaited<ReturnType<typeof createAuthApiApp>>["app"];

export async function startAuthApi(options: AuthApiOptions & { hostname?: string } = {}) {
  const { app, close, port, hostname, logger, env } = await createAuthApiApp(options);
  const { stopped } = await serveHttpServer({
    drainTimeoutMs: env.http.drainTimeoutMs,
    transport: env.http,
    listen: {
      hostname: options.hostname ?? hostname,
      port,
      fetch: (request, server) => app.fetch(request, { peerIp: server.requestIP(request)?.address }),
    },
    close,
    listenFailureMessage: "Auth API listen and cleanup failed",
    onStarted: (server) => logger.info({ event: "auth.api.started", port: server.port }, `server: ${server.url.href}`),
    onStopping: () => logger.info({ event: "auth.api.stopping" }, "Auth API stopping"),
    onStopped: () => logger.info({ event: "auth.api.stopped" }, "Auth API stopped"),
  });
  await stopped;
}
