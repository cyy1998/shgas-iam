import { isOpenEmploymentStatus } from "@iam/contracts-core";
import type { EmploymentRepository } from "./postgres";

export async function lockPrimaryEmploymentSelection(
  store: Pick<EmploymentRepository, "getOpenPrimaryEmploymentIdsByUserId" | "lockEmploymentsByIds">,
  { targetId, primaryUserId }: { targetId?: number; primaryUserId?: number },
) {
  const primaryIds = primaryUserId === undefined ? [] : await store.getOpenPrimaryEmploymentIdsByUserId(primaryUserId);
  return await store.lockEmploymentsByIds(targetId === undefined ? primaryIds : [targetId, ...primaryIds]);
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
