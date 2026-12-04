import type { ClientSnapshotsOptions } from "@backend/identity/client-snapshot/composition";
import { createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import type { DbClient } from "@backend/platform/db";
import { createClientSnapshotRepository } from "@backend/platform/db/client-snapshot";
import type { AfterCommitLoggerPort } from "@backend/platform/unit-of-work";
import type { AdminClientCachePort } from "@backend/surfaces/admin/services/client/client.port";
import { createClientRepository } from "@backend/surfaces/admin/services/client/client.repository";
import type { ClientSsoServiceDeps } from "@backend/surfaces/admin/services/client-sso/client-sso.service";
import { createClientSsoManagement } from "./client-sso-management";

export function createClientSsoSnapshotManagement(options: {
  db: DbClient;
  clientCache: AdminClientCachePort;
  redis: ClientSnapshotsOptions["redis"];
  logger: AfterCommitLoggerPort;
  sessionTermination?: ClientSsoServiceDeps["sessionTermination"];
}) {
  const snapshots = createClientSnapshots({
    redis: options.redis,
    source: createClientSnapshotRepository(options.db),
  });
  const genericClients = createClientRepository(options.db);
  const invalidation = {
    async invalidateClient(clientCode: string) {
      const results = await Promise.allSettled([
        snapshots.invalidateClient(clientCode),
        (async () => {
          const client = await genericClients.getAnyClientByCode(clientCode);
          if (client) await options.clientCache.invalidateClient(client);
        })(),
      ]);
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    },
  };
  return {
    management: createClientSsoManagement({
      ...options,
      invalidation,
    }),
    snapshots,
  };
}
