import type { PublishedUserLoginProfile } from "@backend/directory/domain/user";
import type { AuditLogWriterPort } from "@backend/platform/http/audit-request-context";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { InvalidSsoClientError } from "@backend/protocols/custom-sso/authorization.error";
import { buildOaLoginSuccessAudit } from "@backend/surfaces/auth/services/audit/events/auth.audit";
import { toSessionOrigin } from "@backend/surfaces/auth/services/session/session-origin";
import { UserType } from "@iam/contracts-core";
import { sm3 } from "sm-crypto";
import { LoginFailedError } from "../login.error";
import type { LoginPrincipalSessionPort } from "../login.port";
import type { LoginWithOaInput, LoginWithOaOptions, LoginWithOaResult, OaLoginUser } from "./login-with-oa.type";

export interface LoginWithOaDeps {
  auditLogWriter: AuditLogWriterPort;
  clients: {
    getClientByCode: (clientCode: string) => Promise<{ clientSecret: string } | null>;
  };
  clock: {
    now: () => number;
  };
  config: {
    nodeEnv: string;
  };
  principalSessions: LoginPrincipalSessionPort;
  currentSessions: {
    resolve: (token: string) => Promise<{ subjectIdentifier: string; remainingSeconds: number } | null>;
    logout: (token: string) => Promise<unknown>;
  };
  users: {
    getActiveUserByUsername: (username: string) => Promise<OaLoginUser | null>;
    getLoginProfileById: (userId: number) => Promise<PublishedUserLoginProfile>;
  };
}

function parseOaTimestamp(raw: string): number | null {
  if (!/^\d+$/u.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function createLoginWithOaUseCase(deps: LoginWithOaDeps) {
  async function execute(input: LoginWithOaInput, options: LoginWithOaOptions = {}): Promise<LoginWithOaResult> {
    const client = await deps.clients.getClientByCode(input.clientCode);
    if (client === null) {
      throw new InvalidSsoClientError("非法client代码");
    }
    const timestamp = parseOaTimestamp(input.timestamp);
    if (
      timestamp === null ||
      (deps.config.nodeEnv === "production" && Math.abs(deps.clock.now() - timestamp) >= 300_000)
    ) {
      throw new AuthzUnauthorizedError("token过期");
    }
    const hashString = Buffer.from(
      sm3(`${input.loginId}|${input.timestamp}|${client.clientSecret}${client.clientSecret}`),
      "hex",
    ).toBase64();
    if (hashString !== input.token) {
      throw new AuthzUnauthorizedError("token校验失败");
    }
    const liveUser = await deps.users.getActiveUserByUsername(input.loginId);
    if (liveUser === null) {
      throw new LoginFailedError("用户不存在");
    }
    if (liveUser.userType !== UserType.Formal) {
      throw new LoginFailedError("用户类别不支持OA登录");
    }
    if (input.currentSessionToken) {
      const current = await deps.currentSessions.resolve(input.currentSessionToken);
      if (current?.subjectIdentifier === liveUser.subjectIdentifier) {
        return {
          kind: "reused",
          token: input.currentSessionToken,
          remainingSeconds: current.remainingSeconds,
        };
      }
      if (current !== null) await deps.currentSessions.logout(input.currentSessionToken);
    }
    const loginProfile = await deps.users.getLoginProfileById(liveUser.id);
    const { token: sessionId, remainingSeconds } = await deps.principalSessions.createPrincipalSession(
      liveUser.subjectIdentifier,
      {
        amr: ["oa"],
        origin: toSessionOrigin(options.requestContext),
      },
    );
    await deps.auditLogWriter.recordAuditLog({
      ...options.requestContext,
      ...buildOaLoginSuccessAudit({ ...loginProfile, id: liveUser.id }, input.clientCode),
    });
    return {
      kind: "authenticated",
      token: sessionId,
      ...(remainingSeconds === undefined ? {} : { remainingSeconds }),
      isMobileSet: loginProfile.mobile !== null,
    };
  }

  return { execute };
}

export type LoginWithOaUseCase = ReturnType<typeof createLoginWithOaUseCase>;
