import type { UnitOfWorkPort } from "@backend/platform/unit-of-work";
import type { HumanVerificationAction } from "@backend/surfaces/auth/enums/humanVerification.action";
import type {
  AuthorizedWechatQrBinding,
  WechatQrState,
} from "@backend/surfaces/auth/services/authentication/wechat-qr.state";
import type { WechatExternalIdentity } from "@backend/surfaces/auth/services/authentication/wechat-qr-identity.type";
import type { HumanRiskServicePort } from "@backend/surfaces/auth/services/human-verification/human-verification.port";
import type { HumanVerificationContext } from "@backend/surfaces/auth/services/human-verification/human-verification.type";
import type {
  SmsChallengeConsumeResult,
  SmsChallengeScope,
} from "@backend/surfaces/auth/services/sms-challenge/sms-challenge.type";
import type { ApiUserDocumentChange } from "@backend/surfaces/auth/services/user/user.port";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import type { AuthenticationLoginFailureStatus, AuthenticationLoginRestrictionStatus } from "../login-restriction.type";

export type WechatBindingAccount = {
  id: number;
  subjectIdentifier: string;
  username: string;
  name: string;
};

type CredentialAccount = WechatBindingAccount & { password: string | null };
type WechatBindingSmsScope = Extract<SmsChallengeScope, { purpose: "wechat_bind" }>;

export type VerifiedWechatBindingAccount = WechatBindingAccount &
  ({ method: "password"; password: string } | { method: "mobile"; mobile: string });

export interface WechatQrBindingTxPorts {
  userRepository: {
    lockUserById: (userId: number) => Promise<{ id: number } | null>;
    getUserById: (
      userId: number,
    ) => Promise<(CredentialAccount & { mobile: string | null; wxId: string | null }) | null>;
    setFirstWechatBinding: (userId: number, wxId: string) => Promise<"bound" | "conflict">;
    bindWechatExternalIdentity: (
      userId: number,
      identity: WechatExternalIdentity,
    ) => Promise<{ kind: "bound"; id: number } | { kind: "already_bound" | "binding_conflict" }>;
  };
  auditLogWriter: { recordAuditLog: (input: AuditLogInput) => Promise<void> };
  userDocumentInvalidation: { recordChanges: (changes: readonly ApiUserDocumentChange[]) => Promise<void> };
}

export interface WechatQrBindingPorts {
  users: {
    getUserByUsername: (username: string) => Promise<CredentialAccount | null>;
    getUserByMobile: (mobile: string) => Promise<WechatBindingAccount | null>;
  };
  sms: {
    issue: (scope: WechatBindingSmsScope, expiresAt: number) => Promise<{ retryAfterSeconds: number }>;
    consume: (scope: WechatBindingSmsScope, code: string) => Promise<SmsChallengeConsumeResult>;
  };
  checkSendSource: (ip: string | undefined) => Promise<void>;
  verifyUserPassword: (user: { password: string | null }, password: string) => Promise<boolean>;
  uow: UnitOfWorkPort<WechatQrBindingTxPorts>;
  state: Pick<WechatQrState, "readDesktop" | "reserveBinding" | "finishBinding">;
  credentials: {
    parseWechatBindingPasswordCredential: (
      credential: string,
      request: Pick<AuthorizedWechatQrBinding, "requestId" | "expiresAt">,
    ) => Promise<{ username: string; password: string }>;
  };
  humanVerification: {
    ensureActionAllowed: (
      action:
        | HumanVerificationAction.WechatBindingPassword
        | HumanVerificationAction.WechatBindingSmsSend
        | HumanVerificationAction.WechatBindingSmsVerify,
      token: string | undefined,
      context: HumanVerificationContext,
    ) => Promise<void>;
  };
  humanRisk: Pick<HumanRiskServicePort, "recordLoginFailure">;
  loginRestriction: {
    getRestriction: (userId: number) => Promise<AuthenticationLoginRestrictionStatus | null>;
    recordFailure: (input: {
      userId: number;
      triggerMethod: VerifiedWechatBindingAccount["method"];
    }) => Promise<AuthenticationLoginFailureStatus>;
  };
  requireAccess: (subjectIdentifier: string) => Promise<void>;
  auditLogWriter: WechatQrBindingTxPorts["auditLogWriter"];
}
