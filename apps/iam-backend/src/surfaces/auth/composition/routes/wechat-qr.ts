import type { AuditLogWriter } from "@backend/platform/db/audit";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createCustomSsoWechatQrContinuation } from "@backend/protocols/custom-sso/wechat-qr";
import { createOidcWechatQrContinuation } from "@backend/protocols/oidc/wechat-qr";
import type { createPublicSourceResolver } from "@backend/surfaces/auth/routes/open/public-source";
import {
  createWechatQrDesktopRouter,
  createWechatQrMobileRouter,
} from "@backend/surfaces/auth/routes/sso/wechat-qr.http";
import { createWechatQrContinuationHttp } from "@backend/surfaces/auth/routes/sso/wechat-qr-continuation.http";
import type { createUserSessionAuthenticationAdapter } from "@backend/surfaces/auth/services/authentication/user-session.adapter";
import { createWechatQrState } from "@backend/surfaces/auth/services/authentication/wechat-qr.state";
import {
  createWechatQrDesktopStartUseCase,
  createWechatQrMobileUseCase,
} from "@backend/surfaces/auth/use-cases/authentication/wechat-qr/wechat-qr.use-case";
import { createWechatQrBindingUseCase } from "@backend/surfaces/auth/use-cases/authentication/wechat-qr/wechat-qr-binding.use-case";
import { createWechatQrCompletionUseCase } from "@backend/surfaces/auth/use-cases/authentication/wechat-qr/wechat-qr-completion.use-case";
import type { AuthApiRepositories } from "../repositories";
import type { ApiRuntimePorts } from "../runtime/types";
import type { ApiServices } from "../services";
import type { createAuthApiUnitOfWork } from "../tx";

export function createWechatQrRoutes(options: {
  runtime: ApiRuntimePorts;
  services: ApiServices;
  repositories: AuthApiRepositories;
  auditLogWriter: AuditLogWriter;
  unitOfWork: ReturnType<typeof createAuthApiUnitOfWork>;
  publicSourceIp: ReturnType<typeof createPublicSourceResolver>;
  principalSessions: ReturnType<typeof createUserSessionAuthenticationAdapter>;
}) {
  const { runtime, services, repositories, auditLogWriter, unitOfWork, principalSessions } = options;
  const { env, sessionKernel } = runtime.config;
  const { qr, corpId } = env.integrations.wechat;
  if (!qr.desktop && !qr.mobile) return;

  const state = createWechatQrState(runtime.redis, sessionKernel.namespace);
  const mobile = qr.mobile
    ? createWechatQrMobileRouter(
        createWechatQrMobileUseCase({
          config: { ...qr.mobile, corpId },
          state,
          wechat: runtime.integrations.wechat,
          directory: {
            findRegisteredMember: repositories.user.findRegisteredWechatMember,
            findRegisteredExternalIdentity: repositories.user.findRegisteredWechatExternalIdentity,
          },
        }),
      )
    : undefined;
  if (!qr.desktop) return { mobile };

  const { subjectAccessOperations: operations, loginRestriction } = services;
  const start = createWechatQrDesktopStartUseCase({
    mobileOrigin: qr.desktop.mobileOrigin,
    state,
  });
  const binding = createWechatQrBindingUseCase({
    state,
    users: repositories.user,
    sms: services.smsChallenge,
    checkSendSource: services.smsSendRateLimit.checkWechatBindingSource,
    verifyUserPassword: services.userPassword.verifyUserPassword,
    credentials: services.loginCredential,
    humanVerification: services.cap,
    humanRisk: services.humanRisk,
    loginRestriction,
    auditLogWriter,
    requireAccess: (subjectIdentifier) =>
      operations.run(async (operation) => {
        await operation.acquireForAuthentication(subjectIdentifier);
      }),
    uow: mapUnitOfWork(unitOfWork, (tx) => ({
      userRepository: tx.repositories.user,
      auditLogWriter: tx.auditLogWriter,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });
  const complete = createWechatQrCompletionUseCase({
    state,
    principalSessions,
    auditLogWriter,
    loginRestriction,
    users: services.user,
  });
  const continuation = {
    redis: runtime.redis,
    kernel: services.sessionKernel,
    clients: services.clientSnapshots.client,
  };
  const httpContinuation = createWechatQrContinuationHttp({
    customSso: createCustomSsoWechatQrContinuation({ ...continuation, namespace: sessionKernel.namespace }),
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
      publicSourceIp: options.publicSourceIp,
      ssoOrigin: env.sso.origin,
    }),
    mobile,
  };
}
