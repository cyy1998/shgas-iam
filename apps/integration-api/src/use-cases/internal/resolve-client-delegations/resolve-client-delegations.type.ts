import type { ClientDelegationResolutionQuery } from "@integration-api/services/delegation/client-delegation-resolution.type";

export type ResolveClientDelegationsInput = Omit<ClientDelegationResolutionQuery, "observedAt">;
