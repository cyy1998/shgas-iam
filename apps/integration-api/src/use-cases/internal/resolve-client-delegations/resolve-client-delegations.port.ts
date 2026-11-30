import type {
  ClientDelegationResolutionObservation,
  ClientDelegationResolutionQuery,
} from "@integration-api/services/delegation/client-delegation-resolution.type";

export interface ClientDelegationResolutionPort {
  resolveCurrent: (query: ClientDelegationResolutionQuery) => Promise<ClientDelegationResolutionObservation>;
}

export interface ResolveClientDelegationsUseCaseDeps {
  clock: {
    nowDate: () => Date;
  };
  resolution: ClientDelegationResolutionPort;
}
