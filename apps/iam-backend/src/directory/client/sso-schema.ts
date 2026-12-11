import { ClientSsoRuntimeDtoSchema, ValidatedClientSsoConfigSchema } from "@backend/directory/domain/client";
import { selectClientSchema } from "@backend/platform/db/schema/public";
import { ClientCodeSchema } from "@iam/contracts-core";
import { z } from "zod";

export const ClientSsoAdminDtoSchema = ClientSsoRuntimeDtoSchema.extend({
  url: selectClientSchema.shape.url,
  description: selectClientSchema.shape.description,
  hasSsoSecret: z.boolean(),
});

export function toClientSsoAdminDto(input: unknown) {
  return ClientSsoAdminDtoSchema.parse(input);
}

export const ClientSsoTargetSchema = z.object({ clientCode: ClientCodeSchema }).strict();
export const ClientSsoSelectSchema = z.object({ config: ValidatedClientSsoConfigSchema.nullable() }).strict();
export const ClientSsoEnabledSchema = z.object({ enabled: z.boolean() }).strict();
export const ClientSsoSaveSchema = ClientSsoAdminDtoSchema.pick({
  clientName: true,
  url: true,
  description: true,
  status: true,
})
  .extend({ clientName: z.string().trim().min(1).max(128) })
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, "至少提交一个字段");

export const ClientSsoDetailSchema = ClientSsoAdminDtoSchema.extend({
  allowedActions: z
    .object({
      save: z.boolean(),
      selectProtocol: z.boolean(),
      setEnabled: z.boolean(),
      rotateSecret: z.boolean(),
      readSecret: z.boolean(),
    })
    .strict(),
});
