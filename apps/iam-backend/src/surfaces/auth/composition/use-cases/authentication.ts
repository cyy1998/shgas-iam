import type { AuditLogWriterPort } from "@backend/surfaces/auth/services/audit/audit.context";
import type { LoginPrincipalSessionPort } from "@backend/surfaces/auth/use-cases/authentication/login.port";
import { createLoginWithMobileUseCase } from "@backend/surfaces/auth/use-cases/authentication/login-with-mobile/login-with-mobile.use-case";
import type { LoginWithOaDeps } from "@backend/surfaces/auth/use-cases/authentication/login-with-oa/login-with-oa.use-case";
import { createLoginWithOaUseCase } from "@backend/surfaces/auth/use-cases/authentication/login-with-oa/login-with-oa.use-case";
import { createLoginWithPasswordUseCase } from "@backend/surfaces/auth/use-cases/authentication/login-with-password/login-with-password.use-case";
import { createLoginWithWechatUseCase } from "@backend/surfaces/auth/use-cases/authentication/login-with-wechat/login-with-wechat.use-case";
import { sleep } from "bun";
import type { ApiRuntimePorts } from "../runtime";
import type { ApiServices } from "../services";

interface AuthenticationCompositionOptions {
  auditLogWriter: AuditLogWriterPort;
  runtime: ApiRuntimePorts;
  services: Pick<ApiServices, "cap" | "client" | "humanRisk" | "loginRestriction" | "smsChallenge" | "user"> & {
    principalSessions: LoginPrincipalSessionPort;
    oaCurrentSessions: LoginWithOaDeps["currentSessions"];
  };
}

export function createAuthenticationUseCases({ auditLogWriter, runtime, services }: AuthenticationCompositionOptions) {
  return {
    loginWithMobile: createLoginWithMobileUseCase({
      auditLogWriter,
      humanRisk: services.humanRisk,
      humanVerification: services.cap,
      loginRestriction: services.loginRestriction,
      principalSessions: services.principalSessions,
      users: services.user,
      smsChallenge: services.smsChallenge,
    }),
    loginWithPassword: createLoginWithPasswordUseCase({
      auditLogWriter,
      humanRisk: services.humanRisk,
      humanVerification: services.cap,
      loginRestriction: services.loginRestriction,
      principalSessions: services.principalSessions,
      users: services.user,
    }),
    loginWithOa: createLoginWithOaUseCase({
      auditLogWriter,
      clients: services.client,
      currentSessions: services.oaCurrentSessions,
      clock: runtime.clock,
      config: { nodeEnv: runtime.config.env.nodeEnv },
      principalSessions: services.principalSessions,
      users: services.user,
    }),
    loginWithWechat: createLoginWithWechatUseCase({
      auditLogWriter,
      cache: {
        del: (key) => runtime.redis.del(key),
        get: (key) => runtime.redis.get(key),
        set: (key, value, mode, ttlSeconds) => runtime.redis.set(key, value, mode, ttlSeconds),
      },
      delay: { wait: sleep },
      principalSessions: services.principalSessions,
      users: services.user,
      wechat: runtime.integrations.wechat,
    }),
  };
}
