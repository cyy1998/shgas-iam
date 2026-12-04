import { readEmploymentInventory } from "@backend/directory/repositories/employment.repository";
import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import { createEmploymentVerifier } from "@backend/surfaces/ops/commands/employment/employment-verifier";
import type { OpsLogger } from "./runtime";

export function createEmploymentCommandComposition(options: { databaseUrl: string; logger: OpsLogger }) {
  // The existing Employment diagnostic has no statement deadline; keep PostgreSQL's disabled value.
  const resources = createMaintenancePostgresResources({ databaseUrl: options.databaseUrl, deadlineMs: 0 });
  return {
    logger: options.logger,
    employment: {
      verifier: createEmploymentVerifier({
        inventory: { readAll: () => readEmploymentInventory(resources.db) },
        clock: { nowDate: () => new Date() },
      }),
    },
    shutdown: () => resources.close("command-completed"),
  };
}
