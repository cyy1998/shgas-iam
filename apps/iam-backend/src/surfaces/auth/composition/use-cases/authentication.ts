import type { LoginPrincipalSessions, LoginWithOaDeps } from "@backend/identity/authentication/login";
import {
  createLoginWithMobileUseCase,
  createLoginWithOaUseCase,
  createLoginWithPasswordUseCase,
  createLoginWithWechatUseCase,
} from "@backend/identity/authentication/login";
import type { AuditLogWriter } from "@backend/platform/db/audit";
import { InvalidSsoClientError } from "@backend/protocols/custom-sso/authorization.error";
import { sleep } from "bun";
import type { ApiRuntimePorts } from "../runtime/types";
import type { ApiServices } from "../services";

interface AuthenticationCompositionOptions {
  auditLogWriter: AuditLogWriter;
  runtime: ApiRuntimePorts;
  services: Pick<ApiServices, "cap" | "client" | "humanRisk" | "loginRestriction" | "smsChallenge" | "user"> & {
    principalSessions: LoginPrincipalSessions;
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
      createInvalidClientError: (message) => new InvalidSsoClientError(message),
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
