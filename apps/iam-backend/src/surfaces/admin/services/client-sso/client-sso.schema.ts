import { ClientSsoRuntimeDtoSchema, ValidatedClientSsoConfigSchema } from "@backend/directory/domain/client";
import { ClientCredentialValueSchema } from "@backend/identity/client-snapshot/credentials";
import { selectClientSchema } from "@backend/platform/db/schema/public";
import { ClientCodeSchema } from "@iam/contracts-core";
import { createAdminMutationResultSchema } from "@iam/contracts-directory";
import { z } from "zod";

export const ClientSsoAdminRecordSchema = ClientSsoRuntimeDtoSchema.extend({
  url: selectClientSchema.shape.url,
  description: selectClientSchema.shape.description,
  ssoSecret: selectClientSchema.shape.ssoSecret,
  ssoCredentialId: selectClientSchema.shape.ssoCredentialId,
  ssoSecretUpdatedAt: selectClientSchema.shape.ssoSecretUpdatedAt,
});

export const ClientSsoAdminDtoSchema = ClientSsoRuntimeDtoSchema.extend({
  url: selectClientSchema.shape.url,
  description: selectClientSchema.shape.description,
  hasSsoSecret: z.boolean(),
});

export function toClientSsoAdminDto(input: unknown) {
  const record = ClientSsoAdminRecordSchema.parse(input);
  return ClientSsoAdminDtoSchema.parse({ ...record, hasSsoSecret: record.ssoSecret !== null });
}

export const ClientSsoTargetSchema = z.object({ clientCode: ClientCodeSchema }).strict();
export const ClientSsoSelectSchema = z.object({ config: ValidatedClientSsoConfigSchema.nullable() }).strict();
export const ClientSsoEnabledSchema = z.object({ enabled: z.boolean() }).strict();
export const ClientSsoSaveSchema = ClientSsoAdminRecordSchema.pick({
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
export const ClientSsoMutationResultSchema = createAdminMutationResultSchema(ClientSsoAdminDtoSchema);
export const ClientSsoSecretSchema = ClientCredentialValueSchema.nullable();
