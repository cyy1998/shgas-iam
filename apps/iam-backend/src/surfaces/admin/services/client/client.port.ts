import type { GenericClientCacheIdentity } from "@backend/identity/client-snapshot/generic-cache";

export interface AdminClientRuntimeInvalidationPort {
  invalidateClient: (clientCode: string) => Promise<unknown>;
}

export interface AdminClientMutationLoggerPort {
  error: (fields: Record<string, unknown>, message: string) => void;
}

export interface AdminClientCachePort {
  invalidateClient: (client: GenericClientCacheIdentity) => Promise<unknown>;
  invalidateUpdatedClient: (
    oldClient: GenericClientCacheIdentity,
    newClient: GenericClientCacheIdentity,
  ) => Promise<unknown>;
}
