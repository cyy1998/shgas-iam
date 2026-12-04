import { OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { z } from "zod";

export const OrganizationSchema = z.object({
  id: z.int().min(-2_147_483_648).max(2_147_483_647),
  orgCode: z.string(),
  orgName: z.string(),
  parentId: z.int().min(-2_147_483_648).max(2_147_483_647),
  businessParentId: z.int().min(-2_147_483_648).max(2_147_483_647),
  path: z.string(),
  level: z.enum(OrganizationLevel),
  orgType: z.enum(OrganizationType),
  orderNum: z.int().min(-2_147_483_648).max(2_147_483_647),
  isVirtual: z.boolean(),
  isEntity: z.boolean(),
  status: z.enum(OrganizationStatus),
  isDelete: z.boolean(),
  createTime: z.date(),
  updateTime: z.date(),
});

export const OrganizationDetailSchema = OrganizationSchema.extend({
  parent: OrganizationSchema.nullable(),
  children: z.array(OrganizationSchema),
});

export const OrganizationDtoSchema = OrganizationSchema.pick({
  id: true,
  orgCode: true,
  orgName: true,
  parentId: true,
  businessParentId: true,
  path: true,
  level: true,
  orgType: true,
  orderNum: true,
  isVirtual: true,
  isEntity: true,
  status: true,
  isDelete: true,
  createTime: true,
  updateTime: true,
})
  .extend({
    isLeaf: z.boolean(),
    parentCode: z.string().nullable(),
    parentName: z.string().nullable(),
  })
  .required();

export function toOrganizationDto(input: unknown) {
  const { parent, children, ...org } = OrganizationDetailSchema.parse(input);
  return OrganizationDtoSchema.parse({
    ...org,
    isLeaf: children.length === 0,
    parentCode: parent?.orgCode ?? null,
    parentName: parent?.orgName ?? null,
  });
}

const OrganizationCodeWriteSchema = z
  .string()
  .trim()
  .min(1, "组织编码不能为空")
  .max(64, "组织编码最多64个字符")
  .describe("组织编码");

const OrganizationNameWriteSchema = z.string().trim().min(1, "组织名称不能为空").describe("组织名称");

export const OrganizationCreateDtoSchema = OrganizationSchema.pick({
  orgCode: true,
  orgName: true,
  businessParentId: true,
  path: true,
  level: true,
  orgType: true,
  orderNum: true,
  isVirtual: true,
  isEntity: true,
  status: true,
})
  .partial()
  .required({
    orgCode: true,
    orgType: true,
    orgName: true,
  })
  .extend({
    orgCode: OrganizationCodeWriteSchema,
    orgName: OrganizationNameWriteSchema,
    status: z.literal(OrganizationStatus.Enable).default(OrganizationStatus.Enable),
    path: z.string().default(""),
    level: z.enum(OrganizationLevel).default(OrganizationLevel.One),
    parentCode: z.string().nullish(),
  });

export const OrganizationUpdateDtoSchema = z
  .object({
    orgCode: OrganizationCodeWriteSchema.optional(),
    orgName: OrganizationNameWriteSchema.optional(),
    orgType: z.enum(OrganizationType).optional(),
    status: z.enum(OrganizationStatus).optional(),
  })
  .strict();
