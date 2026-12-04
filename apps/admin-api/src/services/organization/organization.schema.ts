import { createPageQuerySchema } from "@admin-api/lib/pagination/schema";
import { z } from "@hono/zod-openapi";
import { OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts-core";

import { CustomAttributePatchSchema } from "@iam/contracts-core/custom-attributes";
import {
  OrganizationCreateDtoSchema as BaseOrganizationCreateDtoSchema,
  OrganizationUpdateDtoSchema as BaseOrganizationUpdateDtoSchema,
} from "@iam/domain/organization";

export {
  OrganizationDetailSchema,
  OrganizationDtoSchema,
  OrganizationSchema,
  toOrganizationDto,
} from "@iam/domain/organization";

export const OrganizationCreateDtoSchema = BaseOrganizationCreateDtoSchema.extend({
  parentCode: BaseOrganizationCreateDtoSchema.shape.parentCode.clone().openapi({ example: "SR" }),
})
  .openapi("OrganizationCreateDto")
  .extend({ customAttributes: CustomAttributePatchSchema.optional() })
  .openapi("AdminOrganizationCreateDto");

export const OrganizationUpdateDtoSchema = BaseOrganizationUpdateDtoSchema.clone()
  .openapi("OrganizationUpdateDto")
  .extend({ customAttributes: CustomAttributePatchSchema.optional() })
  .openapi("AdminOrganizationUpdateDto");

export const OrganizationPaginationQueryDtoSchema = createPageQuerySchema(
  z.object({
    fuzzyConditions: z.object({
      text: z.string().optional().openapi({ example: "上海" }),
    }),
    exactConditions: z.object({
      orgType: z.enum(OrganizationType).optional().openapi({ example: OrganizationType.Department }),
      status: z.enum(OrganizationStatus).optional().openapi({ example: OrganizationStatus.Enable }),
      parentOrgCode: z.string().optional().openapi({ example: "SR" }),
      ancestorOrgCode: z.string().optional().openapi({
        example: "SR",
        description: "按祖先 orgCode 过滤（闭包表，匹配任意深度后代，不含自身）",
      }),
    }),
  }),
).openapi("OrganizationPaginationQueryDto");

export const OrganizationStatusUpdateDtoSchema = z
  .object({
    status: z.enum(OrganizationStatus),
  })
  .openapi("OrganizationStatusUpdateDto");

export const OrganizationTreeNodeDtoSchema = z
  .object({
    id: z.number(),
    orgCode: z.string(),
    orgName: z.string(),
    orgType: z.enum(OrganizationType),
    status: z.enum(OrganizationStatus),
    level: z.enum(OrganizationLevel),
    parentId: z.number(),
    orderNum: z.number(),
    isLeaf: z.boolean(),
  })
  .openapi("OrganizationTreeNodeDto");

export const OrganizationPathNodeSchema = z
  .object({
    id: z.number(),
    orgCode: z.string(),
    orgName: z.string(),
    orgType: z.enum(OrganizationType),
    status: z.enum(OrganizationStatus),
    level: z.enum(OrganizationLevel),
    parentId: z.number(),
    pathIndex: z.number().int().nonnegative(),
  })
  .openapi("OrganizationPathNode");

export const OrganizationSelectorNodeSchema = z
  .object({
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
  })
  .openapi("OrganizationSelectorNode");

export const OrganizationSelectorQueryDtoSchema = z
  .object({
    parentOrgCode: z.string().nullish().openapi({ example: "SR" }),
    text: z.string().optional().openapi({ example: "信息中心" }),
    orgCode: z.string().optional().openapi({ example: "SR23" }),
    visibleStatuses: z
      .array(z.enum(OrganizationStatus))
      .optional()
      .openapi({
        example: [OrganizationStatus.Enable],
      }),
    selectableOrgTypes: z
      .array(z.enum(OrganizationType))
      .optional()
      .openapi({ example: [OrganizationType.Department] }),
    selectableStatuses: z
      .array(z.enum(OrganizationStatus))
      .optional()
      .openapi({ example: [OrganizationStatus.Enable] }),
    pageSize: z.int().positive().max(200).default(50),
  })
  .openapi("OrganizationSelectorQueryDto");

export const OrganizationChildrenQueryDtoSchema = z
  .object({
    parentOrgCode: z.string().nullish().openapi({ example: "SR" }),
    pageNum: z.int().positive().default(1),
    pageSize: z.int().positive().max(500).default(50),
  })
  .openapi("OrganizationChildrenQueryDto");
