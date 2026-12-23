import { type UserDocumentSourceChange, UserDocumentSourceChangeSchema } from "@backend/directory/source-changes";
import { UserDocumentRebuildReason } from "@backend/platform/db/schema/public";
import { z } from "zod";
import { DocumentTraceSchema } from "../../trace";

export { type UserDocumentSourceChange, UserDocumentSourceChangeSchema } from "@backend/directory/source-changes";

export const UserDocumentSourceSchema = z.strictObject({
  change: UserDocumentSourceChangeSchema,
  reason: z.enum(UserDocumentRebuildReason).optional(),
  ...DocumentTraceSchema.shape,
});
export type UserDocumentSource = z.infer<typeof UserDocumentSourceSchema>;

export function userDocumentSourceReason(kind: UserDocumentSourceChange["kind"]): UserDocumentRebuildReason {
  switch (kind) {
    case "user":
      return UserDocumentRebuildReason.UserUpdated;
    case "employment":
      return UserDocumentRebuildReason.EmploymentUpdated;
    case "organization":
    case "organization-custom-attributes":
      return UserDocumentRebuildReason.OrganizationUpdated;
    case "custom-attribute-definition":
      return UserDocumentRebuildReason.CustomAttributeDefinitionUpdated;
    case "position":
      return UserDocumentRebuildReason.PositionUpdated;
    case "role":
    case "role-assignment":
      return UserDocumentRebuildReason.RoleUpdated;
    case "organization-responsibility-assignment":
    case "organization-responsibility-type":
      return UserDocumentRebuildReason.OrganizationResponsibilityAssignmentUpdated;
  }
}
