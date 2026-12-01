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
