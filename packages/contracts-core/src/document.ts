import { z } from "zod";
import { PublishedCustomAttributesSchema } from "./custom-attributes";
import { OrganizationLevel } from "./enums/organization.level";
import { OrganizationStatus } from "./enums/organization.status";
import { UserStatus } from "./enums/user.status";
import { UserType } from "./enums/user.type";
import { DocumentResponsibilitySchema, OrganizationReferenceSchema } from "./organization-reference";

// Filters and sorting use the fixed directory shape. Custom Attributes are only selected and returned.
export const OrganizationDocumentQueryableSchema = OrganizationReferenceSchema.safeExtend({
  level: z.enum(OrganizationLevel),
  status: z.enum(OrganizationStatus),
  isVirtual: z.boolean(),
  isEntity: z.boolean(),
}).superRefine((organization, context) => {
  if (organization.level !== organization.path.length) {
    context.addIssue({ code: "custom", path: ["level"], message: "组织层级必须与完整路径一致" });
  }
});

export const OrganizationDocumentSchema = OrganizationDocumentQueryableSchema.safeExtend({
  customAttributes: PublishedCustomAttributesSchema,
});

const documentUserQueryableSchema = z.object({
  subjectIdentifier: z.uuid(),
  username: z.string().min(1).max(64),
  name: z.string().min(1).max(64),
  mobile: z.string().max(20).nullable(),
  wxId: z.string().max(255).nullable(),
  userType: z.enum(UserType),
  status: z.enum(UserStatus),
});

const documentEmploymentQueryableSchema = z.object({
  isPrimary: z.boolean(),
  organization: OrganizationReferenceSchema,
  position: z.object({ code: z.string().min(1), name: z.string().min(1) }),
  responsibilities: z.array(DocumentResponsibilitySchema),
  roles: z.array(z.string().min(1)),
});

export const UserDocumentQueryableSchema = documentUserQueryableSchema.extend({
  employments: z.array(documentEmploymentQueryableSchema),
});

export const DocumentUserSchema = documentUserQueryableSchema.extend({
  customAttributes: PublishedCustomAttributesSchema,
});

export const DocumentEmploymentSchema = documentEmploymentQueryableSchema.extend({
  organization: OrganizationReferenceSchema.safeExtend({ customAttributes: PublishedCustomAttributesSchema }),
  position: documentEmploymentQueryableSchema.shape.position.extend({
    customAttributes: PublishedCustomAttributesSchema,
  }),
});

export const UserDocumentSchema = DocumentUserSchema.extend({
  employments: z.array(DocumentEmploymentSchema),
});

export type OrganizationDocument = z.infer<typeof OrganizationDocumentSchema>;
export type UserDocument = z.infer<typeof UserDocumentSchema>;
