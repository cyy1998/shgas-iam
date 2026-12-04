import type { SubjectAccessMutationReceipt } from "@backend/identity/subject-access";

export interface AdminUserEmploymentReaderPort {
  getAllEmploymentsByUserIdForAdmin: (userId: number) => Promise<Array<{ id: number }>>;
}

export interface AdminUserEffectiveRoleResolverPort {
  resolveEffectiveRoles: (input: { employmentIds: readonly number[] }) => Promise<
    ReadonlyMap<
      number,
      readonly {
        id: number;
        roleCode: string;
      }[]
    >
  >;
}

export interface AdminSubjectAccessLifecyclePort {
  run: <T>(input: {
    subjectIdentifier: string;
    disposition:
      | "disabled"
      | "awaiting_publication"
      | "restore_previous"
      | ((result: T) => "disabled" | "awaiting_publication" | "restore_previous");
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
