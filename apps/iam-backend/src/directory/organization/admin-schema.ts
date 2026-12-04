import {
  OrganizationCreateDtoSchema as BaseOrganizationCreateDtoSchema,
  OrganizationUpdateDtoSchema as BaseOrganizationUpdateDtoSchema,
} from "@backend/directory/domain/organization";
import { OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import type { CustomAttributeValues } from "@iam/contracts-core/custom-attributes";
import { CustomAttributePatchSchema } from "@iam/contracts-core/custom-attributes";
import { z } from "zod";

export const OrganizationCreateDtoSchema = BaseOrganizationCreateDtoSchema.extend({
  parentCode: BaseOrganizationCreateDtoSchema.shape.parentCode.clone(),
}).extend({ customAttributes: CustomAttributePatchSchema.optional() });

export const OrganizationUpdateDtoSchema = BaseOrganizationUpdateDtoSchema.clone().extend({
  customAttributes: CustomAttributePatchSchema.optional(),
});

export const OrganizationPaginationQueryDtoSchema = z.object({
  conditions: z.object({
    fuzzyConditions: z.object({
      text: z.string().optional(),
    }),
    exactConditions: z.object({
      orgType: z.enum(OrganizationType).optional(),
      status: z.enum(OrganizationStatus).optional(),
      parentOrgCode: z.string().optional(),
      ancestorOrgCode: z.string().optional(),
    }),
  }),
  pageNum: z.int().positive().default(1),
  pageSize: z.int().positive().default(10),
});

export const OrganizationTreeNodeDtoSchema = z.object({
  id: z.number(),
  orgCode: z.string(),
  orgName: z.string(),
  orgType: z.enum(OrganizationType),
  status: z.enum(OrganizationStatus),
  level: z.enum(OrganizationLevel),
  parentId: z.number(),
  orderNum: z.number(),
  isLeaf: z.boolean(),
});

export const OrganizationPathNodeSchema = z.object({
  id: z.number(),
  orgCode: z.string(),
  orgName: z.string(),
  orgType: z.enum(OrganizationType),
  status: z.enum(OrganizationStatus),
  level: z.enum(OrganizationLevel),
  parentId: z.number(),
  pathIndex: z.number().int().nonnegative(),
});

export const OrganizationSelectorNodeSchema = z.object({
  id: z.number(),
  orgCode: z.string(),
  orgName: z.string(),
  orgType: z.enum(OrganizationType),
  status: z.enum(OrganizationStatus),
  level: z.enum(OrganizationLevel),
  parentId: z.number(),
  isLeaf: z.boolean(),
  fullPath: z.array(OrganizationPathNodeSchema),
  pathText: z.string(),
  selectable: z.boolean(),
});

export const OrganizationSelectorQueryDtoSchema = z.object({
  parentOrgCode: z.string().nullish(),
  text: z.string().optional(),
  orgCode: z.string().optional(),
  visibleStatuses: z.array(z.enum(OrganizationStatus)).optional(),
  selectableOrgTypes: z.array(z.enum(OrganizationType)).optional(),
  selectableStatuses: z.array(z.enum(OrganizationStatus)).optional(),
  pageSize: z.int().positive().max(200).default(50),
});

export const OrganizationChildrenQueryDtoSchema = z.object({
  parentOrgCode: z.string().nullish(),
  pageNum: z.int().positive().default(1),
  pageSize: z.int().positive().max(500).default(50),
});

export type OrganizationCreateDto = z.infer<typeof OrganizationCreateDtoSchema>;
export type OrganizationUpdateDto = z.infer<typeof OrganizationUpdateDtoSchema>;
export type OrganizationUpdateValues = Omit<OrganizationUpdateDto, "customAttributes"> & {
  customAttributes?: CustomAttributeValues;
};
export type OrganizationPaginationQueryDto = z.infer<typeof OrganizationPaginationQueryDtoSchema>;
export type OrganizationTreeNodeDto = z.infer<typeof OrganizationTreeNodeDtoSchema>;
export type OrganizationPathNode = z.infer<typeof OrganizationPathNodeSchema>;
export type OrganizationSelectorNode = z.infer<typeof OrganizationSelectorNodeSchema>;
export type OrganizationSelectorQueryDto = z.infer<typeof OrganizationSelectorQueryDtoSchema>;

export interface AdminOrganizationReadScope {
  organizationIds: readonly number[];
  rootOrganizationIds: readonly number[];
}
