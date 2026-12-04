import { CommonErrorCode } from "./enums/api-error-code";
import { isRetryableServiceUnavailable } from "./retryable-service-unavailable";

export const SUBJECT_ACCESS_DISABLED = "SUBJECT_ACCESS_DISABLED";

export function isSubjectAccessUnavailableError(error: unknown): boolean {
  return (
    isRetryableServiceUnavailable(error) && "code" in error && error.code === CommonErrorCode.SubjectAccessUnavailable
  );
}

export const subjectAccessTransitionTargets = ["enabled", "disabled", "rollback"] as const;
export type SubjectAccessTransitionTarget = (typeof subjectAccessTransitionTargets)[number];

export interface SubjectAccessBeginReceipt {
  readonly subjectIdentifier: string;
  readonly transitionId: string;
}

export interface SubjectAccessMutationReceipt extends SubjectAccessBeginReceipt {
  readonly ownerToken: string;
}

export type SubjectAccessTransitionResolution =
  | {
      readonly status: "committed";
      readonly targetState: "enabled" | "disabled";
    }
  | {
      readonly status: "rolled_back";
    }
  | {
      readonly status: "unresolved";
    };

export interface SubjectAccessTransitionRecoveryAuthority {
  readonly resolve: (input: {
    readonly subjectIdentifier: string;
    readonly transitionId: string;
  }) => Promise<SubjectAccessTransitionResolution>;
}
