import type { HumanVerificationAction } from "@auth-api/enums/humanVerification.action";
import type { SessionOrigin } from "@auth-api/services/session/session-origin";
import type { SmsChallengeConsumeResult, SmsChallengeScope } from "@auth-api/services/sms-challenge/sms-challenge.type";
import type { AuditActorType, AuditDetails, AuditOutcome } from "@iam/contracts/audit";
import type { PublishedUserLoginProfile } from "@iam/domain/user";
import type { AuthenticationLoginFailureStatus, AuthenticationLoginRestrictionStatus } from "../login-restriction.type";
import type { MobileLoginUser } from "./login-with-mobile.type";

export interface MobileLoginAuditInput {
  action: string;
  outcome: AuditOutcome;
  actorType: AuditActorType;
  actorUserId?: number | null;
  actorName?: string | null;
  actorUsername?: string | null;
  actorClientCode?: string | null;
  actorSystemKey?: string | null;
  targetType: string;
  targetId?: number | null;
  targetCode?: string | null;
  targetName?: string | null;
  sourceApp?: string;
  requestId?: string | null;
  traceId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  route?: string | null;
  method?: string | null;
  details?: AuditDetails;
}

export interface MobileLoginRestrictionPort {
  recordFailure: (input: { userId: number; triggerMethod: "mobile" }) => Promise<AuthenticationLoginFailureStatus>;
  clearLoginState: (userId: number) => Promise<unknown>;
  getRestriction: (userId: number) => Promise<AuthenticationLoginRestrictionStatus | null>;
}

export interface MobilePrincipalSessionPort {
  createPrincipalSession: (
    subjectIdentifier: string,
    options: {
      amr: readonly ["sms"];
      origin?: SessionOrigin;
    },
  ) => Promise<{ token: string; remainingSeconds?: number }>;
}

export interface LoginWithMobileDeps {
  auditLogWriter: {
    recordAuditLog: (input: MobileLoginAuditInput) => Promise<void>;
  };
  humanRisk: {
    recordLoginFailure: (
      action: HumanVerificationAction.MobileLogin,
      context: {
        subject?: string;
        ip?: string;
        requestId?: string | null;
        traceId?: string | null;
      },
    ) => Promise<void>;
  };
  humanVerification: {
    ensureActionAllowed: (
      action: HumanVerificationAction.MobileLogin,
      token: string | undefined,
      context: {
        subject?: string;
        ip?: string;
        requestId?: string | null;
        traceId?: string | null;
      },
    ) => Promise<void>;
  };
  loginRestriction: MobileLoginRestrictionPort;
  principalSessions: MobilePrincipalSessionPort;
  users: {
    getActiveUserByMobile: (phoneNumber: string) => Promise<MobileLoginUser | null>;
    getLoginProfileById: (userId: number) => Promise<PublishedUserLoginProfile>;
  };
  smsChallenge: {
    consume: (
      scope: Extract<SmsChallengeScope, { purpose: "login" }>,
      code: string,
    ) => Promise<SmsChallengeConsumeResult>;
  };
}
