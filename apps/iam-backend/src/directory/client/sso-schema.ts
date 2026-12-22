import {
  ClientSsoRuntimeDtoSchema,
  GenericClientRecordSchema,
  ValidatedClientSsoConfigSchema,
} from "@backend/directory/domain/client";
import {
  CLIENT_SSO_SECRET_DEFAULT_OVERLAP_HOURS,
  CLIENT_SSO_SECRET_MAX_OVERLAP_HOURS,
  CLIENT_SSO_SECRET_MIN_OVERLAP_HOURS,
  type StoredClientSsoSecretSlot,
} from "@backend/platform/runtime/client-sso-secret";
import { ClientCodeSchema } from "@iam/contracts-core";
import { z } from "zod";

export const ClientSsoAdminDtoSchema = ClientSsoRuntimeDtoSchema.extend({
  url: GenericClientRecordSchema.shape.url,
  description: GenericClientRecordSchema.shape.description,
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

const timestamp = z.iso.datetime({ offset: true });
const credential = z.object({ credentialId: z.uuid(), createdAt: timestamp });
export const ClientSsoSecretStateSchema = z.object({
  current: credential.nullable(),
  previous: credential.extend({ expiresAt: timestamp, lastUsedAt: timestamp.nullable() }).nullable(),
});

type SlotMetadata = Pick<StoredClientSsoSecretSlot, "slot" | "credentialId" | "createdAt" | "expiresAt" | "lastUsedAt">;

export function toClientSsoSecretState(slots: readonly SlotMetadata[]) {
  const current = slots.find((slot) => slot.slot === "current");
  const previous = slots.find((slot) => slot.slot === "previous");
  return {
    current: current
      ? { credentialId: current.credentialId, createdAt: new Date(current.createdAt).toISOString() }
      : null,
    previous:
      previous?.expiresAt && Date.parse(previous.expiresAt) > Date.now()
        ? {
            credentialId: previous.credentialId,
            createdAt: new Date(previous.createdAt).toISOString(),
            expiresAt: new Date(previous.expiresAt).toISOString(),
            lastUsedAt: previous.lastUsedAt === null ? null : new Date(previous.lastUsedAt).toISOString(),
          }
        : null,
  };
}

export const IssuedClientSsoSecretSchema = credential.extend({ secret: z.string() });
export const ClientSsoRotateSchema = ClientSsoTargetSchema.extend({
  overlapHours: z
    .int()
    .min(CLIENT_SSO_SECRET_MIN_OVERLAP_HOURS)
    .max(CLIENT_SSO_SECRET_MAX_OVERLAP_HOURS)
    .default(CLIENT_SSO_SECRET_DEFAULT_OVERLAP_HOURS),
  forceReplacePrevious: z.boolean().default(false),
});

export const ClientSsoDetailSchema = ClientSsoAdminDtoSchema.extend({
  ssoSecretState: ClientSsoSecretStateSchema,
  allowedActions: z
    .object({
      save: z.boolean(),
      selectProtocol: z.boolean(),
      setEnabled: z.boolean(),
      rotateSecret: z.boolean(),
      revokePreviousSecret: z.boolean(),
      revokeAllSecrets: z.boolean(),
    })
    .strict(),
});
