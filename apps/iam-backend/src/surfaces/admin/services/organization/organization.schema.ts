import {
  OrganizationCreateDtoSchema as BaseOrganizationCreateDtoSchema,
  OrganizationUpdateDtoSchema as BaseOrganizationUpdateDtoSchema,
} from "@backend/directory/domain/organization";
import { createPageQuerySchema } from "@backend/surfaces/admin/lib/pagination/schema";
import { OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { CustomAttributePatchSchema } from "@iam/contracts-core/custom-attributes";
import { z } from "zod";

export {
  OrganizationDetailSchema,
  OrganizationDtoSchema,
  OrganizationSchema,
  toOrganizationDto,
} from "@backend/directory/domain/organization";

export const OrganizationCreateDtoSchema = BaseOrganizationCreateDtoSchema.extend({
  parentCode: BaseOrganizationCreateDtoSchema.shape.parentCode.clone(),
}).extend({ customAttributes: CustomAttributePatchSchema.optional() });

export const OrganizationUpdateDtoSchema = BaseOrganizationUpdateDtoSchema.clone().extend({
  customAttributes: CustomAttributePatchSchema.optional(),
});

export const OrganizationPaginationQueryDtoSchema = createPageQuerySchema(
  z.object({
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
);

export const OrganizationStatusUpdateDtoSchema = z.object({
  status: z.enum(OrganizationStatus),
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
