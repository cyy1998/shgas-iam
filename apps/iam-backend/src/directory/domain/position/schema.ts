import { PositionStatus } from "@iam/contracts-core";
import { z } from "zod";

export const PositionDtoSchema = z.object({
  id: z.int().min(-2_147_483_648).max(2_147_483_647),
  posCode: z.string().max(64),
  description: z.string().max(500).nullable(),
  status: z.enum(PositionStatus),
  createTime: z.date(),
  updateTime: z.date(),
  isDelete: z.boolean(),
  posName: z.string().max(128),
});
