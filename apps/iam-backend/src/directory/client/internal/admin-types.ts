import type { ClientSsoConfig } from "@iam/contracts-core";
import type { z } from "zod";
import type {
  AdminClientRecordSchema,
  ClientAdminDetailDtoSchema,
  ClientAdminListDtoSchema,
  ClientCreateDtoSchema,
  ClientPaginationQueryDtoSchema,
  ClientUpdateDtoSchema,
} from "../admin-schema";
import type { ClientSsoSaveSchema } from "../sso-schema";

export type ClientAdminListDto = z.infer<typeof ClientAdminListDtoSchema>;
export type ClientAdminDetailDto = z.infer<typeof ClientAdminDetailDtoSchema>;
export type AdminClientRecord = z.infer<typeof AdminClientRecordSchema>;
export interface ClientCreateDto extends z.infer<typeof ClientCreateDtoSchema> {}
export interface ClientUpdateDto extends z.infer<typeof ClientUpdateDtoSchema> {}
export interface ClientPaginationQueryDto extends z.infer<typeof ClientPaginationQueryDtoSchema> {}

// biome-ignore lint/suspicious/noExplicitAny: Preserve the public JSON type, including filter interfaces without index signatures.
export type ClientAdmissionFilter = string | number | boolean | Record<string, any> | any[];
export type ClientSsoSave = z.infer<typeof ClientSsoSaveSchema>;
export interface ClientSsoStorageUpdate extends ClientSsoSave {
  ssoConfig?: ClientSsoConfig | null;
  ssoEnabled?: boolean;
  ssoSecret?: string;
  ssoCredentialId?: string;
  ssoSecretUpdatedAt?: string;
}
