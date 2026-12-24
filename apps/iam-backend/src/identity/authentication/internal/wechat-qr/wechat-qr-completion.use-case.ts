import type { PublishedUserLoginProfile } from "@backend/directory/domain/user";
import { LoginRestrictionUnavailableError } from "@backend/identity/login-restriction/login-restriction";
import type { AuditLogWriter } from "@backend/platform/runtime/audit";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import { buildWechatLoginSuccessAudit } from "../auth.audit";
import { LoginFailedError } from "../login/login.error";
import { LoginProtectionUnavailableError } from "../login/login-protection.error";
import type { AuthenticationLoginRestriction } from "../login/login-restriction.type";
import { formatTemporaryLoginRestrictionMessage } from "../login/login-restriction-message";
import { authentication } from "../login/login-session";
import type { LoginSessions } from "../login/user-session.adapter";
import type { WechatQrBrowser, WechatQrState } from "./wechat-qr.state";

interface WechatQrCompletionDeps {
  state: Pick<WechatQrState, "readDesktop" | "claimDesktop">;
  users: {
    getActiveUserById: (userId: number) => Promise<{ id: number; subjectIdentifier: string } | null>;
    getLoginProfileById: (userId: number) => Promise<PublishedUserLoginProfile>;
  };
  loginRestriction: Pick<AuthenticationLoginRestriction, "getRestriction">;
  auditLogWriter: AuditLogWriter;
}

export type WechatQrDesktopContinuation = { browser: WechatQrBrowser } & (
  | { decision: "continue" }
  | { decision: "restart" }
  | {
      decision: "login";
      clientCode: string;
      clientName: string;
      expiresAt: number;
      createClaimedPrincipalSession: LoginSessions["createClaimedPrincipalSession"];
    }
);

export function createWechatQrCompletionUseCase(options: WechatQrCompletionDeps) {
  const { state, users, loginRestriction, auditLogWriter } = options;

  return {
    async execute(continuation: WechatQrDesktopContinuation, requestId: string, requestContext: AuditRequestContext) {
      if (continuation.decision === "continue") return { kind: "existing" as const };
      if (continuation.decision === "restart") return { kind: "restart" as const };
      const request = await state.readDesktop(continuation.browser, requestId);
      if (request?.status === "waiting" || request?.status === "binding_required") return { kind: "pending" as const };
      if (request?.status !== "confirmed") return { kind: "restart" as const };

      const { member } = request;
      const activeUser = await users.getActiveUserById(member.userId);
      if (!activeUser || activeUser.subjectIdentifier !== member.subjectIdentifier) {
        throw new LoginFailedError("账号不可用");
      }
      const restriction = await loginRestriction.getRestriction(member.userId).catch((error: unknown) => {
        if (error instanceof LoginRestrictionUnavailableError) throw new LoginProtectionUnavailableError(error);
        throw error;
      });
      if (restriction) throw new LoginFailedError(formatTemporaryLoginRestrictionMessage(restriction));
      const profile = await users.getLoginProfileById(member.userId);
      const session = await continuation.createClaimedPrincipalSession(
        member.subjectIdentifier,
        authentication("wechat", requestContext),
        () => state.claimDesktop(continuation.browser, requestId, member, continuation.expiresAt),
        async () => {
          await auditLogWriter.recordAuditLog({
            ...requestContext,
            ...buildWechatLoginSuccessAudit({ ...profile, id: member.userId }, "cross_device"),
          });
        },
      );
      if (!session) return { kind: "restart" as const };
      return { kind: "created" as const, ...session };
    },
  };
}

export type WechatQrCompletionUseCase = ReturnType<typeof createWechatQrCompletionUseCase>;
