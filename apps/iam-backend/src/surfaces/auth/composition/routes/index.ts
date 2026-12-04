import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import {
  requireSubjectAccessOperation,
  SubjectAccessOperationDeniedError,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import type { AuditLogWriter } from "@backend/platform/db/audit";
import type { CreateAppOptions } from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { sensitiveNoStore } from "@backend/platform/http/http";
import {
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_DEFINITION,
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME,
} from "@backend/platform/http/http/custom-sso-delivery.openapi";
import { createPublicAuthenticationHandler } from "@backend/platform/http/middlewares/public-authentication";
import type { PublicBindings } from "@backend/platform/http/types/lib";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import type { CustomSsoSubjectDeliveryCapability } from "@backend/protocols/custom-sso/internal/subject-delivery";
import { createCustomSsoOperations } from "@backend/protocols/custom-sso/protocol/operations";
import { shouldPreserveCustomSsoSessionCookie } from "@backend/protocols/custom-sso/protocol-validation.error";
import { createRootSessionService } from "@backend/protocols/custom-sso/root-session";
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
import { createUserSessionAuthenticationAdapter } from "@backend/surfaces/auth/services/authentication/user-session.adapter";
import { OK, SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import { createPermittedClientSubjectProjectionService } from "@iam/contracts-core/subject-projection";
import type { MiddlewareHandler } from "hono";
import type { AuthApiRepositories } from "../repositories";
import type { ApiRuntimePorts } from "../runtime/types";
import type { ApiServices } from "../services";
import type { createAuthApiUnitOfWork } from "../tx";
import type { ApiUseCases } from "../use-cases";
import { createAuthenticationUseCases } from "../use-cases/authentication";
import { createWechatQrRoutes } from "./wechat-qr";

export function createAuthApiRoutes(options: {
  verifyDatabase: () => Promise<unknown>;
  auditLogWriter: AuditLogWriter;
  runtime: ApiRuntimePorts;
  services: ApiServices;
  useCases: ApiUseCases;
  repositories: AuthApiRepositories;
  unitOfWork: ReturnType<typeof createAuthApiUnitOfWork>;
}): CreateAppOptions["routes"] {
  const { auditLogWriter, runtime, services, useCases } = options;
  const { sessionKernel: kernel, subjectAccessOperations: operations, subjectFacts, clientSnapshots } = services;
  const retryAfterSeconds = runtime.config.env.sso.projectionRetryAfterSeconds;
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
    credentials: services.credentials,
    redis: runtime.redis,
    namespace: runtime.config.sessionKernel.namespace,
    tokenTtlSeconds: runtime.config.sessionKernel.clientSessionTtlSeconds,
    business: { audit: auditLogWriter, logger: runtime.logger },
  });
  const principalSessions = createUserSessionAuthenticationAdapter(kernel, operations);
  const config = { userSessionTtlSeconds: runtime.config.sessionKernel.userSessionTtlSeconds };
  const authentication = createAuthenticationUseCases({
    auditLogWriter,
    runtime,
    services: {
      ...services,
      principalSessions,
      oaCurrentSessions: {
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
      },
    },
  });
  const login = createRootAuthHandlers({ authentication, config, loginCredentialParser: services.loginCredential });
  const callbacks = createRootSsoHandlers({ authentication, config });
  const publicSourceIp = createPublicSourceResolver(runtime.config.env.trustedProxyCidrs);
  const open = createOpenHandlers({
    wechatQrEnabled: runtime.config.env.integrations.wechat.qr.desktop !== null,
    accountRecovery: useCases.accountRecovery,
    recoveryRateLimit: services.recoveryRateLimit,
    publicSourceIp,
    logger: runtime.logger,
    smsCooldownSeconds: runtime.config.env.smsChallenge.cooldownSeconds,
    auditLogWriter,
    clientService: services.client,
    humanVerification: services.cap,
    humanRiskService: services.humanRisk,
    smsChallenge: services.smsChallenge,
    smsLogin: services.smsSendRateLimit,
    userService: services.user,
  });

  const health = createRouter();
  health.get("/health", async (c) => {
    try {
      await runtime.redis.ping();
      return c.json({ status: "ok" }, OK);
    } catch {
      return c.json({ status: "unavailable" }, SERVICE_UNAVAILABLE);
    }
  });
  health.get("/ready", async (c) => {
    try {
      await Promise.all([runtime.redis.ping(), runtime.smsChallengeRedis.ping(), options.verifyDatabase()]);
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
    createPublicAuthenticationHandler<CustomSsoSubjectDeliveryCapability>({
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
    userService: services.user,
    mobileBinding: services.userMobileBinding,
  });
  account.openapi(accountRoutes.passwordChange, accountHandlers.passwordChange);
  account.openapi(accountRoutes.mobileSet, accountHandlers.mobileSet);
  account.openapi(accountRoutes.mobileSendCode, accountHandlers.mobileSendCode);

  const auth = createRouter()
    .openapi(authRoutes.loginPassword, login.loginPassword)
    .openapi(authRoutes.loginMobile, login.loginMobile)
    .route("/", createOpenRoute(open))
    .route("/", createImageCaptchaRoutes(services.imageCaptcha))
    .route("/account", account);
  const sso = createRouter()
    .openapi(ssoRoutes.loginOA, callbacks.loginOA)
    .openapi(ssoRoutes.loginWX, callbacks.loginWX);
  const qr = createWechatQrRoutes({ ...options, principalSessions, publicSourceIp });
  if (qr?.desktop) auth.route("/wechat-qr", qr.desktop);
  if (qr?.mobile) sso.route("/wechat-qr/mobile", qr.mobile);
  return {
    "./src/routes/health/health.index.ts": { default: health },
    "./src/routes/auth/auth.index.ts": { default: auth },
    "./src/routes/sso/sso.index.ts": { default: sso },
  };
}
