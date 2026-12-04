import type { DbClient } from "@backend/platform/db";
import { PositionStatus } from "@iam/contracts-core";

export function createPositionRepository(db: DbClient) {
  return {
    async getPositionByCode(posCode: string) {
      return (
        (await db.query.positions.findFirst({
          where: { posCode, status: PositionStatus.Enable, isDelete: false },
        })) ?? null
      );
    },
  };
}

export type PositionRepository = ReturnType<typeof createPositionRepository>;
