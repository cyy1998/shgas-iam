import {
  PositionDetailSchema,
  PositionDtoSchema,
  PositionMemberCountDetailSchema,
} from "@backend/surfaces/admin/services/position/position.schema";
import { positionStatusToString } from "@iam/contracts-core";
import { CustomAttributeDefinitionSchema, CustomAttributeValuesSchema } from "@iam/contracts-core/custom-attributes";
import { z } from "zod";

export const PositionCreatedVoSchema = PositionDtoSchema.extend({
  customAttributes: CustomAttributeValuesSchema.optional(),
});

export const PositionVoSchema = PositionDtoSchema.extend({
  statusText: z.string(),
  memberNumber: z.number(),
});

export const PositionDetailVoSchema = PositionVoSchema.extend({
  customAttributes: CustomAttributeValuesSchema.optional(),
  customAttributeDefinitions: z.array(CustomAttributeDefinitionSchema).optional(),
});

export function toPositionVo(input: unknown) {
  const e = PositionDetailSchema.parse(input);
  const dto = PositionDtoSchema.parse(e);
  return PositionVoSchema.parse({
    ...dto,
    statusText: positionStatusToString[dto.status],
    memberNumber: e.employments.length,
  });
}

export function toPositionMemberCountVo(input: unknown) {
  const detail = PositionMemberCountDetailSchema.parse(input);
  const dto = PositionDtoSchema.parse(detail);
  return PositionDetailVoSchema.parse({
    ...dto,
    ...(detail.customAttributes !== undefined ? { customAttributes: detail.customAttributes } : {}),
    ...(detail.customAttributeDefinitions !== undefined
      ? { customAttributeDefinitions: detail.customAttributeDefinitions }
      : {}),
    statusText: positionStatusToString[dto.status],
    memberNumber: detail.memberNumber,
  });
}
