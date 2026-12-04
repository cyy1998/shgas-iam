import { ClientCodeSchema, ClientStatus } from "@iam/contracts-core";
import { z } from "zod";

export const GenericClientRecordSchema = z.object({
  id: z.int().min(-2_147_483_648).max(2_147_483_647),
  clientCode: ClientCodeSchema,
  clientName: z.string().max(128),
  clientSecret: z.string().max(255),
  url: z.string().max(128).nullable(),
  status: z.enum(ClientStatus),
  description: z.string().max(500).nullable(),
  isDelete: z.boolean(),
  createTime: z.date(),
  updateTime: z.date(),
});

export const GenericClientRuntimeDtoSchema = GenericClientRecordSchema.extend({
  extAttributes: z.object({}).strict(),
}).strict();

export function toGenericClientRuntimeDto(input: unknown) {
  return GenericClientRuntimeDtoSchema.parse({ ...GenericClientRecordSchema.parse(input), extAttributes: {} });
}
