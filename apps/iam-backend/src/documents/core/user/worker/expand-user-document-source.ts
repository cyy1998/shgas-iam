import { createOrganizationResponsibilityResolver } from "@backend/directory/assignment-resolution/organization-responsibility";
import { createRoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import type { DbClient } from "@backend/platform/db";
import { RoleAssignmentTargetType } from "@iam/contracts-core";
import { createUserDocumentAffectedUserRepository } from "./affected-user.repository";

export async function expandUserDocumentSource(db: DbClient, source: UserDocumentSourceChange, observedAt: Date) {
  const repository = createUserDocumentAffectedUserRepository(
    db,
    createRoleAssignmentResolver(db),
    createOrganizationResponsibilityResolver(db),
  );
  switch (source.kind) {
    case "user":
    case "employment":
    case "organization-responsibility-assignment":
      return [source.userId];
    case "organization":
      return [
        ...new Set([
          ...(await repository.findByOrganizationIds([source.organizationId])),
          ...(await repository.findResponsibilityHoldersByOrganizationIds([source.organizationId], observedAt)),
        ]),
      ];
    case "organization-custom-attributes":
      return await repository.findByOrganizationCustomAttributes([source.organizationId], observedAt);
    case "custom-attribute-definition":
      return await repository.findByCustomAttributeDefinition(source.entityType, source.attributeCode, observedAt);
    case "position":
      return await repository.findByPositionIds([source.positionId]);
    case "role":
      return await repository.findByRoleIds([source.roleId]);
    case "organization-responsibility-type":
      return await repository.findResponsibilityHoldersByTypeCodes(source.typeCodes, observedAt);
    case "role-assignment":
      switch (source.targetType) {
        case RoleAssignmentTargetType.Organization:
          return await repository.findByOrganizationIds([source.targetId]);
        case RoleAssignmentTargetType.Position:
          return await repository.findByPositionIds([source.targetId]);
        case RoleAssignmentTargetType.Employment:
          return await repository.findByEmploymentIds([source.targetId]);
      }
  }
}
