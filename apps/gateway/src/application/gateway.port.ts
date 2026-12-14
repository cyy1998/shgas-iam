import type { ClientStatus } from "@iam/contracts-core";
import type { ManifestObject, ResourceKind } from "../domain/types";

export interface GatewayClientCredential {
  clientSecret: string;
  status: ClientStatus;
  isDelete: boolean;
}

export interface GatewayCredentialReader {
  readByClientCode(clientCode: string): Promise<GatewayClientCredential | null>;
}

export interface GatewayRemoteReader {
  read(signal?: AbortSignal): Promise<Record<ResourceKind, ManifestObject[]>>;
}

export interface GatewayRemoteWriter {
  assertRestorableDeletions(
    targets: ReadonlyArray<{ kind: ResourceKind; id: string }>,
    signal?: AbortSignal,
  ): Promise<void>;
  upsert(kind: ResourceKind, id: string, value: ManifestObject, signal?: AbortSignal): Promise<void>;
  delete(kind: ResourceKind, id: string, signal?: AbortSignal): Promise<void>;
}

export class GatewayRemoteReadError extends Error {
  readonly operation = "read";

  constructor(
    readonly reason: "invalid" | "unavailable",
    options?: ErrorOptions,
  ) {
    super(
      reason === "invalid"
        ? "APISIX returned an invalid or incomplete resource list"
        : "APISIX resource reading failed",
      options,
    );
  }
}

export class GatewayRemoteWriteError extends Error {
  readonly operation = "write";

  constructor(
    readonly effect: "rejected" | "unknown",
    options?: ErrorOptions,
  ) {
    super(
      effect === "rejected" ? "APISIX rejected a configuration write" : "APISIX configuration write outcome is unknown",
      options,
    );
  }
}
