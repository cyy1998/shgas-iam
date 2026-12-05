import { type ClientSnapshotReader, ClientSnapshotUnavailableError } from "@backend/identity/client-snapshot";
import { AuthzMaintenanceError } from "@backend/platform/runtime/errors";
import { ClientSsoProtocol, ClientStatus, RETRYABLE_SERVICE_UNAVAILABLE } from "@iam/contracts-core";
import { InvalidSsoClientError } from "../authorization.error";

export class CustomSsoTrafficGateUnavailableError extends Error {
  public readonly retryability = RETRYABLE_SERVICE_UNAVAILABLE;

  constructor(options?: { cause?: unknown }) {
    super("Custom SSO client traffic state is temporarily unavailable", options);
    this.name = "CustomSsoTrafficGateUnavailableError";
  }
}

export async function acquireCustomSsoClient(clients: ClientSnapshotReader, clientCode: string) {
  let snapshot: Awaited<ReturnType<ClientSnapshotReader["acquire"]>>;
  try {
    snapshot = await clients.acquire(clientCode);
  } catch (error) {
    if (error instanceof ClientSnapshotUnavailableError) throw new CustomSsoTrafficGateUnavailableError();
    throw error;
  }
  if (snapshot.kind === "present" && snapshot.value.status === ClientStatus.Maintenance)
    throw new AuthzMaintenanceError();
  if (
    snapshot.kind !== "present" ||
    snapshot.value.clientCode !== clientCode ||
    snapshot.value.status !== ClientStatus.Enable ||
    !snapshot.value.ssoEnabled ||
    snapshot.value.ssoConfig?.protocol !== ClientSsoProtocol.CustomSso
  ) {
    throw new InvalidSsoClientError();
  }
  return { ...snapshot.value, ssoConfig: snapshot.value.ssoConfig };
}
