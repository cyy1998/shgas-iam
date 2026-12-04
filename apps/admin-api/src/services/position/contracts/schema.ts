import { selectPositionSchema } from "@iam/db/schema";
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
