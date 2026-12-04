import { selectPositionSchema } from "@backend/platform/db/schema/public";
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
export const PositionSchema = PositionDtoSchema;
