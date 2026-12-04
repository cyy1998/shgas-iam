import { DomainBusinessError, DomainHttpStatus } from "@backend/directory/domain";
import { EmploymentSchema } from "@backend/directory/employment/admin-schema";
import { insertPositionSchema, selectPositionSchema, updatePositionSchema } from "@backend/platform/db/schema/public";
import { PositionStatus } from "@iam/contracts-core";
import type { CustomAttributeValues } from "@iam/contracts-core/custom-attributes";
import {
  CustomAttributeDefinitionSchema,
  CustomAttributePatchSchema,
  CustomAttributeValuesSchema,
} from "@iam/contracts-core/custom-attributes";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { z } from "zod";

export const PositionDtoSchema = z.object(
  selectPositionSchema.pick({
    id: true,
    posCode: true,
    posName: true,
    status: true,
    description: true,
    isDelete: true,
    createTime: true,
    updateTime: true,
  }).shape,
);

export { PositionNotFoundError } from "@backend/directory/domain/employment/errors";

export class PositionCodeExistsError extends DomainBusinessError {
  constructor(message: string = "岗位编码已存在") {
    super(message, {
      code: DirectoryErrorCode.PositionCodeExists,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

export class PositionHasEmploymentError extends DomainBusinessError {
  constructor(message: string = "该岗位存在开放任职，无法停用或删除") {
    super(message, {
      code: DirectoryErrorCode.PositionHasEmployment,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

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

export const PositionPaginationQueryDtoSchema = z.object({
  conditions: z.object({
    fuzzyConditions: z.object({
      text: z.string().optional(),
    }),
    exactConditions: z.object({
      statuses: z.array(z.enum(PositionStatus)).optional(),
    }),
  }),
  pageNum: z.int().positive().default(1),
  pageSize: z.int().positive().default(10),
});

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

export interface PositionCreateDto extends z.infer<typeof PositionCreateDtoSchema> {}
export type PositionDetail = z.infer<typeof PositionDetailSchema>;
export interface PositionFuzzyQueryDto extends z.infer<typeof PositionPaginationQueryDtoSchema> {}
export type PositionSearchResult = PositionDetail[];
export interface PositionUpdateDto extends z.infer<typeof PositionUpdateDtoSchema> {}
export type PositionCreateValues = Omit<PositionCreateDto, "customAttributes"> & {
  customAttributes?: CustomAttributeValues;
};
export type PositionUpdateValues = Omit<PositionUpdateDto, "customAttributes"> & {
  customAttributes?: CustomAttributeValues;
};
