import {
  createMaintenanceInventory,
  createMaintenanceRemoval,
  createMaintenanceVerifier,
  type MaintenanceRemovalRedis,
} from "@backend/identity/session-kernel/maintenance";

export type SessionClearMode = "inventory" | "apply" | "verify";

interface Report {
  matching: number;
  removed: number;
  unknown: number;
}

export function createSessionClearScope(
  redis: MaintenanceRemovalRedis,
  prefix: string,
  mode: SessionClearMode,
  signal: AbortSignal,
) {
  const { inventory } = createMaintenanceInventory(redis, prefix);
  const { apply } = createMaintenanceRemoval(redis, prefix);
  const { verify } = createMaintenanceVerifier(redis, prefix);
  return async function run() {
    if (mode === "verify") return { ...(await verify(signal)), removed: 0, unknown: 0 };
    const report: Report = { matching: 0, removed: 0, unknown: 0 };
    let cursor = "0";
    let pages = 0;
    do {
      signal.throwIfAborted();
      if (++pages > 100_000) throw new Error("Session cleanup page budget exhausted");
      const page: Awaited<ReturnType<typeof inventory>> & { removed?: number } = await (mode === "apply"
        ? apply({ cursor })
        : inventory({ cursor }));
      signal.throwIfAborted();
      cursor = page.nextCursor;
      report.matching += page.matching;
      report.removed += page.removed ?? 0;
      report.unknown += page.unknown;
    } while (cursor !== "0");
    return report;
  };
}
