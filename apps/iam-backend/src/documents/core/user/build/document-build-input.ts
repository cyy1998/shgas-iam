import type { Organization } from "@backend/directory/domain/organization";
import type { User } from "@backend/directory/domain/user";
import type {
  DocumentResponsibility,
  EmploymentStatus,
  OrganizationResponsibilityTypeCode,
  PositionStatus,
  RoleType,
} from "@iam/contracts-core";
import type { CustomAttributeValues } from "@iam/contracts-core/custom-attributes";
import type { DocumentCustomAttributeDefinition } from "../../custom-attribute-fields";

interface WithAttributes {
  customAttributes: CustomAttributeValues;
}

export type DocumentUserInput = Pick<
  User,
  "id" | "subjectIdentifier" | "username" | "name" | "mobile" | "wxId" | "userType" | "status" | "isDelete"
> &
  WithAttributes;

export interface DocumentResponsibilityRow extends Omit<DocumentResponsibility, "type">, WithAttributes {
  employmentId: number;
  typeCode: OrganizationResponsibilityTypeCode;
}

export interface DocumentBuildEnrichment {
  responsibilityRows: DocumentResponsibilityRow[];
  responsibilityTypes: { code: OrganizationResponsibilityTypeCode; name: string; displayOrder: number }[];
  customAttributeDefinitions: DocumentCustomAttributeDefinition[];
}

export interface DocumentBuildInput extends DocumentBuildEnrichment {
  users: DocumentUserInput[];
  employments: {
    id: number;
    userId: number;
    posId: number;
    orgId: number;
    isDelete: boolean;
    isPrimary: boolean;
    status: EmploymentStatus;
  }[];
  positions: (WithAttributes & {
    id: number;
    posCode: string;
    posName: string;
    status: PositionStatus;
    isDelete: boolean;
  })[];
  orgPathRows: (WithAttributes &
    Pick<Organization, "id" | "orgCode" | "orgName" | "orgType" | "level" | "parentId" | "status" | "isDelete"> & {
      descendantId: number;
      depth: number;
    })[];
  roleRows: ({ employmentId: number; roleCode: string } & (
    | { roleType: RoleType.Client; clientCode: string }
    | { roleType: RoleType.Global }
  ))[];
}
