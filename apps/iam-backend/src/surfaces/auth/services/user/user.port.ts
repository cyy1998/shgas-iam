import type { PublishedUserLoginProfile, User } from "@backend/directory/domain/user";
import type { SubjectAccessMutationReceipt, SubjectAccessTransitionTarget } from "@backend/identity/subject-access";
import type { AuditLogWriterPort } from "@backend/platform/http/audit-request-context";
import type { UnitOfWorkPort } from "@backend/platform/unit-of-work";
import type { PasswordHasherPort, RedisPort } from "@backend/surfaces/auth/composition/runtime/types";
import type {
  SmsChallengeConsumeResult,
  SmsChallengeScope,
} from "@backend/surfaces/auth/services/sms-challenge/sms-challenge.type";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";

export interface ApiUserDocumentChange {
  readonly kind: "user";
  readonly userId: number;
}

export interface UserDocumentReaderPort {
  getLoginProfileByUserId: (userId: number) => Promise<PublishedUserLoginProfile>;
  getMobileByUsername: (username: string) => Promise<string | null>;
}

export interface UserTransactionStorePort {
  getUserByUsername: (username: string) => Promise<User | null>;
  setPassword: (userId: number, password: string) => Promise<unknown>;
  setMobile: (userId: number, phoneNumber: string) => Promise<{ id: number } | null>;
  updateEnabledUserStatus: (userId: number, status: User["status"]) => Promise<User | null>;
}

type MobileBindingScope = Extract<SmsChallengeScope, { purpose: "bind_mobile" }>;

export interface UserMobileBindingDeps {
  userRepository: { isMobileRegisteredByOtherUser: (phone: string, userId: number) => Promise<boolean> };
  smsChallenge: {
    issue: (scope: MobileBindingScope) => Promise<{ retryAfterSeconds: number }>;
    consume: (scope: MobileBindingScope, code: string) => Promise<SmsChallengeConsumeResult>;
  };
  checkValidPhoneNumber: (phone: string) => boolean;
  redis: Pick<RedisPort, "eval">;
  auditLogWriter: AuditLogWriterPort;
}

export interface UserRequestOptions {
  requestContext?: AuditRequestContext;
}

export interface ApiSubjectAccessLifecyclePort {
  run: <T>(input: {
    subjectIdentifier: string;
    disposition: "disabled" | "awaiting_publication";
    mutate: (receipt: SubjectAccessMutationReceipt) => Promise<T>;
    revokeSessions?: (
      result: T,
      context: {
        invalidatedSubjectAccessTransitionId: string;
      },
    ) => Promise<unknown>;
    observability?: {
      requestId?: string;
      traceId?: string;
    };
  }) => Promise<T>;
}

export interface ApiUserSessionRevocationPort {
  revokeUserSessions: (input: {
    subjectIdentifier: string;
    reason: "user_disabled";
    onlySubjectAccessTransitionId: string;
  }) => Promise<unknown>;
}

export interface UserPasswordHelperDeps {
  passwordHasher: PasswordHasherPort;
}

export interface UserTransactionPorts {
  userRepository: UserTransactionStorePort;
  auditLogWriter: AuditLogWriterPort;
  subjectAccessMutation: {
    runMutation: <T>(
      receipt: SubjectAccessMutationReceipt,
      mutation: () => Promise<T>,
      resolveTarget: (result: T) => SubjectAccessTransitionTarget,
    ) => Promise<T>;
  };
  userDocumentInvalidation: {
    recordChanges: (changes: readonly ApiUserDocumentChange[]) => Promise<void>;
  };
}

export type UserUnitOfWorkPort = UnitOfWorkPort<UserTransactionPorts>;
