import type { PasswordHasherPort, RedisPort } from "@auth-api/composition/runtime";
import type { ApiRequestContext, AuditLogWriterPort } from "@auth-api/services/audit/audit.context";
import type { SmsChallengeConsumeResult, SmsChallengeScope } from "@auth-api/services/sms-challenge/sms-challenge.type";
import type { PublishedUserLoginProfile, User } from "@iam/domain/user";
import type { SubjectAccessMutationReceipt, SubjectAccessTransitionTarget } from "@iam/subject-access";
import type { UnitOfWorkPort } from "@iam/unit-of-work";

export interface ApiUserDocumentChange {
  readonly kind: "user";
  readonly userId: number;
}

export interface UserDocumentReaderPort {
  getLoginProfileByUserId: (userId: number) => Promise<PublishedUserLoginProfile>;
  getMobileByUsername: (username: string) => Promise<string | null>;
}

export interface UserStorePort {
  findUserIdentityByUsername: (username: string) => Promise<{ id: number } | null>;
  getUserById: (userId: number) => Promise<User | null>;
  getUserBySubjectIdentifier: (subjectIdentifier: string) => Promise<User | null>;
  getUserByUsername: (username: string) => Promise<User | null>;
  getUserByWxId: (wxId: string) => Promise<User | null>;
  getUserByMobile: (mobile: string) => Promise<User | null>;
  updateEnabledUserStatus: (userId: number, status: User["status"]) => Promise<User | null>;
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
  requestContext?: ApiRequestContext;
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

export interface UserServiceDeps {
  userRepository: UserStorePort;
  documentQuery: UserDocumentReaderPort;
  mobileBinding: {
    consumeBindingCode: (
      userId: number,
      phoneNumber: string,
      code: string,
      options?: UserRequestOptions,
    ) => Promise<void>;
  };
  passwordHelper: {
    assertStrongPassword: (password: string) => void;
    hashUserPassword: (password: string) => Promise<string>;
    verifyUserPassword: (user: { password: string | null }, inputPassword: string) => Promise<boolean>;
  };
  sessionRevocation: ApiUserSessionRevocationPort;
  subjectAccessLifecycle: ApiSubjectAccessLifecyclePort;
  uow: UserUnitOfWorkPort;
}
