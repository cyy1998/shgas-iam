import type { AdminOperationId } from "@backend/directory/authorization/admin";
import {
  EmploymentNotFoundError,
  EmploymentOrganizationScopeMismatchError,
} from "@backend/directory/domain/employment/errors";

export type EmploymentMutationAuthorization<OperationId extends AdminOperationId, Identifier extends string | number> =
  | { kind: "full" }
  | {
      kind: "scoped";
      organizationIds: readonly number[];
      denyMutation: (input: {
        operationId: OperationId;
        resourceIdentifier: Identifier;
        reason: "RESOURCE_OUT_OF_SCOPE";
        concealExistence: true;
      }) => never;
    };

type EmploymentScopeTarget<OperationId extends AdminOperationId, Identifier extends string | number> = {
  authorization?: EmploymentMutationAuthorization<OperationId, Identifier>;
  operationId: OperationId;
  resourceIdentifier: Identifier;
};

function denyOutOfScope<OperationId extends AdminOperationId, Identifier extends string | number>(
  authorization: Extract<EmploymentMutationAuthorization<OperationId, Identifier>, { kind: "scoped" }>,
  target: Omit<EmploymentScopeTarget<OperationId, Identifier>, "authorization">,
): never {
  return authorization.denyMutation({ ...target, reason: "RESOURCE_OUT_OF_SCOPE", concealExistence: true });
}

export function throwMissingEmployment<OperationId extends AdminOperationId, Identifier extends string | number>({
  authorization,
  ...target
}: EmploymentScopeTarget<OperationId, Identifier>): never {
  if (authorization?.kind === "scoped") denyOutOfScope(authorization, target);
  throw new EmploymentNotFoundError();
}

export function assertEmploymentMutationScope<
  OperationId extends AdminOperationId,
  Identifier extends string | number,
>({ authorization, orgId, ...target }: EmploymentScopeTarget<OperationId, Identifier> & { orgId: number }) {
  if (authorization?.kind === "scoped" && !authorization.organizationIds.includes(orgId)) {
    denyOutOfScope(authorization, target);
  }
}

export async function assertEmploymentOrganizationScope(
  organizationReader: {
    isOrganizationDescendantOf: (descendantOrgId: number, ancestorOrgCode: string) => Promise<boolean>;
  },
  orgId: number,
  expectedAncestorOrgCode: string | undefined,
  mismatchMessage: string,
) {
  if (expectedAncestorOrgCode === undefined) {
    return;
  }
  const matches = await organizationReader.isOrganizationDescendantOf(orgId, expectedAncestorOrgCode);
  if (!matches) {
    throw new EmploymentOrganizationScopeMismatchError(mismatchMessage);
  }
}
