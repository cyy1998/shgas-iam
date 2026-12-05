import {
  ClientCodeSchema,
  ClientSsoConfigSchema,
  ClientStatus,
  RETRYABLE_SERVICE_UNAVAILABLE,
} from "@iam/contracts-core";
import { z } from "zod";

export const DEFAULT_TTL_SECONDS = 30;

export const ClientSnapshotValueSchema = z
  .object({
    clientCode: ClientCodeSchema,
    clientName: z.string(),
    status: z.enum(ClientStatus),
    ssoEnabled: z.boolean(),
    ssoConfig: ClientSsoConfigSchema.nullable(),
    admissionEnabled: z.boolean(),
    admissionFilter: z.record(z.string(), z.unknown()).nullable(),
  })
  .refine((value) => !value.ssoEnabled || value.ssoConfig !== null)
  .refine((value) => !value.admissionEnabled || value.admissionFilter !== null);

export type ClientSnapshotValue = z.infer<typeof ClientSnapshotValueSchema>;
export type ClientSnapshot<T = ClientSnapshotValue> =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly value: T };
export interface ClientSnapshotReader<T = ClientSnapshotValue> {
  readonly acquire: (clientCode: string) => Promise<ClientSnapshot<T>>;
}
export interface ClientSnapshotSource {
  readonly loadClient: (clientCode: string) => Promise<unknown | null>;
}
export interface ClientSnapshotRedis {
  readonly get: (key: string) => Promise<string | null>;
  readonly set: (key: string, value: string, mode: "EX", ttlSeconds: number) => Promise<unknown>;
  readonly del: (...keys: string[]) => Promise<unknown>;
}
export class ClientSnapshotUnavailableError extends Error {
  public readonly retryability = RETRYABLE_SERVICE_UNAVAILABLE;

  constructor() {
    super("Client Snapshot unavailable");
    this.name = "ClientSnapshotUnavailableError";
  }
}
