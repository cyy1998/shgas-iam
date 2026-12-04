import {
  createMaintenanceInventory,
  createMaintenanceRemoval,
  createMaintenanceVerifier,
  type MaintenanceRemovalRedis,
} from "@backend/identity/session-kernel/maintenance";
import type { SessionClearInput } from "@backend/surfaces/ops/commands/session-clear/arguments";

interface Report {
  matching: number;
  removed: number;
  unknown: number;
}
interface Owner {
  name: string;
  run: () => Promise<Report>;
}

export function createSessionClearMaintenance(
  redis: MaintenanceRemovalRedis,
  input: SessionClearInput,
  signal: AbortSignal,
): Owner[] {
  const owners: Owner[] = [];
  const scopes = [
    { owner: "kernel", namespace: input.kernelNamespace, keyFamily: "unified" },
    { owner: "custom-sso", namespace: input.customNamespace, keyFamily: "custom-sso" },
    { owner: "oidc", namespace: input.oidcNamespace, keyFamily: "oidc" },
  ];
  for (const { owner, namespace, keyFamily } of scopes) {
    if (input.owner !== "all" && input.owner !== owner) continue;
    if (!namespace) throw new Error("Maintenance scope is incomplete");
    const prefix = `${namespace}:${keyFamily}:`;
    const { inventory } = createMaintenanceInventory(redis, prefix);
    const { apply } = createMaintenanceRemoval(redis, prefix);
    const { verify } = createMaintenanceVerifier(redis, prefix);
    owners.push({
      name: `unified-${owner}`,
      async run() {
        if (input.mode === "verify") return { ...(await verify(signal)), removed: 0, unknown: 0 };
        const report: Report = { matching: 0, removed: 0, unknown: 0 };
        let cursor = "0";
        let pages = 0;
        do {
          signal.throwIfAborted();
          if (++pages > 100_000) throw new Error("Session cleanup page budget exhausted");
          const page: Awaited<ReturnType<typeof inventory>> & { removed?: number } = await (input.mode === "apply"
            ? apply({ cursor })
            : inventory({ cursor }));
          signal.throwIfAborted();
          cursor = page.nextCursor;
          report.matching += page.matching;
          report.removed += page.removed ?? 0;
          report.unknown += page.unknown;
        } while (cursor !== "0");
        return report;
      },
    });
  }
  return owners;
}
