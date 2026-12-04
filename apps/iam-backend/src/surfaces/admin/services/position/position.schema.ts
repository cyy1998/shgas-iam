import { insertPositionSchema, updatePositionSchema } from "@backend/platform/db/schema/public";
import { createPageQuerySchema } from "@backend/surfaces/admin/lib/pagination/schema";
import { EmploymentSchema } from "@backend/surfaces/admin/services/employment/employment.schema";
import { PositionDtoSchema } from "@backend/surfaces/admin/services/position/contracts";
import { PositionStatus } from "@iam/contracts-core";
import {
  CustomAttributeDefinitionSchema,
  CustomAttributePatchSchema,
  CustomAttributeValuesSchema,
} from "@iam/contracts-core/custom-attributes";
import { z } from "zod";

export { PositionDtoSchema };

export const PositionDetailSchema = PositionDtoSchema.extend({
  employments: z.lazy(() => z.array(EmploymentSchema)),
});

export const PositionMemberCountDetailSchema = PositionDtoSchema.extend({
  memberNumber: z.number().int().nonnegative(),
  customAttributes: CustomAttributeValuesSchema.optional(),
  customAttributeDefinitions: z.array(CustomAttributeDefinitionSchema).optional(),
});

const PositionCodeInputSchema = z.string().trim().min(1, "岗位编码不能为空").max(64, "岗位编码最多64个字符");

const PositionNameInputSchema = z.string().trim().min(1, "岗位名称不能为空").max(128, "岗位名称最多128个字符");

export const PositionCreateDtoSchema = insertPositionSchema
  .pick({
    posCode: true,
    posName: true,
    description: true,
    status: true,
  })
  .extend({
    posCode: PositionCodeInputSchema,
    posName: PositionNameInputSchema,
    customAttributes: CustomAttributePatchSchema.optional(),
  });

export const PositionPaginationQueryDtoSchema = createPageQuerySchema(
  z.object({
    fuzzyConditions: z.object({
      text: z.string().optional(),
    }),
    exactConditions: z.object({
      statuses: z.array(z.enum(PositionStatus)).optional(),
    }),
  }),
);

export const PositionUpdateDtoSchema = updatePositionSchema
  .pick({
    posCode: true,
    posName: true,
    description: true,
    status: true,
  })
  .extend({
    posCode: PositionCodeInputSchema.optional(),
    posName: PositionNameInputSchema.optional(),
    customAttributes: CustomAttributePatchSchema.optional(),
  });

export const PositionStatusUpdateDtoSchema = updatePositionSchema
  .pick({
    status: true,
  })
  .required();
