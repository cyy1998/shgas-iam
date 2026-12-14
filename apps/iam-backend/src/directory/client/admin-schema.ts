import { createStatusField } from "@backend/directory/admin/create-status";
import { createPageQuerySchema } from "@backend/directory/admin/pagination";
import { ClientSsoRuntimeDtoSchema, GenericClientRecordSchema } from "@backend/directory/domain/client";
import { ClientSsoProtocol, ClientStatus } from "@iam/contracts-core";
import { z } from "zod";

/** Ordinary management projection; SSO credentials are never selected into this record. */
export const ClientAdminStorageSchema = GenericClientRecordSchema.extend({
  ssoEnabled: ClientSsoRuntimeDtoSchema.shape.ssoEnabled,
  ssoConfig: ClientSsoRuntimeDtoSchema.shape.ssoConfig,
  hasSsoSecret: z.boolean(),
});
const ClientAdminDtoSchema = ClientAdminStorageSchema.extend({ extAttributes: z.object({}).strict() });
export const ClientAdminListDtoSchema = ClientAdminDtoSchema;
export const ClientAdminDetailDtoSchema = ClientAdminDtoSchema;
export function toClientAdminListDto(input: unknown) {
  return ClientAdminListDtoSchema.parse({ ...ClientAdminStorageSchema.parse(input), extAttributes: {} });
}
export function toClientAdminDetailDto(input: unknown) {
  return ClientAdminDetailDtoSchema.parse({ ...ClientAdminStorageSchema.parse(input), extAttributes: {} });
}

export const AdminClientRecordSchema = ClientAdminDtoSchema;

export function toAdminClientRecord(input: unknown) {
  return AdminClientRecordSchema.parse({ ...ClientAdminStorageSchema.parse(input), extAttributes: {} });
}

export const ClientPaginationQueryDtoSchema = createPageQuerySchema(
  z
    .object({
      fuzzyConditions: z
        .object({
          text: z.string().optional(),
        })
        .strict(),
      exactConditions: z
        .object({
          statuses: z.array(z.enum(ClientStatus)).optional(),
          ssoProtocols: z.array(z.enum(ClientSsoProtocol)).optional(),
          ssoEnabled: z.boolean().optional(),
        })
        .strict(),
    })
    .strict(),
);

const clientWriteFields = GenericClientRecordSchema.shape;
const extAttributes = z.strictObject({});

export const ClientCreateDtoSchema = z.strictObject({
  clientCode: clientWriteFields.clientCode,
  status: createStatusField(clientWriteFields.status),
  clientName: clientWriteFields.clientName,
  clientSecret: clientWriteFields.clientSecret,
  description: clientWriteFields.description.optional(),
  url: clientWriteFields.url.optional(),
  extAttributes: extAttributes.default({}),
});

export const ClientUpdateDtoSchema = GenericClientRecordSchema.pick({
  description: true,
  status: true,
  clientName: true,
  clientSecret: true,
  url: true,
})
  .extend({ extAttributes })
  .partial()
  .strict();

export const ClientStatusUpdateDtoSchema = z.object({
  status: z.enum(ClientStatus),
});
