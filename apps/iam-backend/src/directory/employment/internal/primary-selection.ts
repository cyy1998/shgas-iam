import { isOpenEmploymentStatus } from "@iam/contracts-core";
import type { EmploymentRepository } from "./postgres";

export async function lockPrimaryEmploymentSelection(
  store: Pick<EmploymentRepository, "selectEmploymentAndOpenPrimaryIds" | "lockEmploymentsByIds">,
  targetId: number,
) {
  const ids = await store.selectEmploymentAndOpenPrimaryIds(targetId);
  return await store.lockEmploymentsByIds(ids);
}

export async function clearLockedPrimaryEmployments(
  store: Pick<EmploymentRepository, "updateEmploymentRecord">,
  selected: Awaited<ReturnType<EmploymentRepository["lockEmploymentsByIds"]>>,
  excludeEmploymentId?: number,
) {
  const clearedIds: number[] = [];
  for (const row of selected) {
    if (row.id === excludeEmploymentId || row.isDelete || !row.isPrimary || !isOpenEmploymentStatus(row.status)) {
      continue;
    }
    const updated = await store.updateEmploymentRecord(row.id, { isPrimary: false });
    if (updated == null) throw new Error("Locked Employment primary update returned no row");
    clearedIds.push(row.id);
  }
  return clearedIds;
}
