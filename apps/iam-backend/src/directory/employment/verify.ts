import { readEmploymentInventory } from "@backend/directory/repositories/employment.repository";
import type { Database } from "@backend/platform/db";
import { type EmploymentInventoryRow, evaluateEmploymentInventory } from "./internal/verify";

export function createEmploymentVerifier(deps: {
  inventory: { readAll: () => Promise<EmploymentInventoryRow[]> };
  clock: { nowDate: () => Date };
}) {
  return {
    async verify() {
      const verifiedAt = deps.clock.nowDate();
      return evaluateEmploymentInventory(await deps.inventory.readAll(), verifiedAt);
    },
  };
}

export function verifyEmployments(db: Database) {
  return createEmploymentVerifier({
    inventory: { readAll: () => readEmploymentInventory(db) },
    clock: { nowDate: () => new Date() },
  }).verify();
}
