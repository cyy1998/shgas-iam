import { EmploymentAlreadyExistsError } from "@backend/directory/domain/employment/errors";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { compactUpdate, firstRow } from "@backend/platform/db/query-utils";
import { employments } from "@backend/platform/db/schema/public";
import { and, eq } from "@backend/platform/db/sql";
import type { SqlSession } from "@backend/platform/unit-of-work";
import type { EmploymentStatus } from "@iam/contracts-core";

const EMPLOYMENT_ACTIVE_RELATIONSHIP_UNIQUE_INDEX = "employment_active_relationship_unique_idx";

export type AdminEmploymentRecordUpdate = {
  isPrimary?: boolean;
  startTime?: string | null;
  endTime?: string | null;
  description?: string | null;
  status?: EmploymentStatus;
};

export function createEmploymentWriteStore(db: Pick<SqlSession, "select" | "update">) {
  return {
    async lockEmploymentById(id: number) {
      return firstRow(
        await db
          .select()
          .from(employments)
          .where(and(eq(employments.id, id), eq(employments.isDelete, false)))
          .for("update"),
      );
    },
    async updateEmploymentRecord(id: number, data: AdminEmploymentRecordUpdate) {
      try {
        const updated = firstRow(
          await db
            .update(employments)
            .set(compactUpdate(data))
            .where(and(eq(employments.id, id), eq(employments.isDelete, false)))
            .returning(),
        );
        if (updated === null) throw new Error("Employment update returned no row");
        return updated;
      } catch (error) {
        if (isEmploymentActiveRelationshipUniqueViolation(error))
          throw new EmploymentAlreadyExistsError("相同任职关系已存在");
        throw error;
      }
    },
  };
}

export function isEmploymentActiveRelationshipUniqueViolation(error: unknown) {
  const detail = extractPostgresError(error);
  return detail?.code === "23505" && detail.constraint === EMPLOYMENT_ACTIVE_RELATIONSHIP_UNIQUE_INDEX;
}
