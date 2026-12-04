import { ClientSsoConfigSchema } from "@iam/contracts-core";
import { z } from "zod";
import { GenericClientRecordSchema } from "./schema";

export const ClientSsoRuntimeDtoSchema = GenericClientRecordSchema.pick({
  id: true,
  clientCode: true,
  clientName: true,
  status: true,
  isDelete: true,
}).extend({
  ssoEnabled: z.boolean(),
  ssoConfig: ClientSsoConfigSchema.nullable(),
});

export function toClientSsoRuntimeDto(input: unknown) {
  return ClientSsoRuntimeDtoSchema.parse(input);
}
