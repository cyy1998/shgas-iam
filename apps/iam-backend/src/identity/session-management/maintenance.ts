import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import { clearAllSessionsAndTokens, inventorySessionsAndTokens } from "../session-kernel/postgres";

export function createSessionMaintenance(databaseUrl: string, deadlineMs: number) {
  const { db, close } = createMaintenancePostgresResources({ databaseUrl, deadlineMs, scope: "session" });
  return {
    close,
    run(mode: "inventory" | "apply" | "verify") {
      return mode === "apply" ? clearAllSessionsAndTokens(db) : inventorySessionsAndTokens(db);
    },
  };
}
