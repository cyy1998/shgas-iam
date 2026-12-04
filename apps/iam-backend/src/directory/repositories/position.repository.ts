import type { DbClient } from "@backend/platform/db";
import { PositionStatus } from "@iam/contracts-core";

export function createPositionRepository(db: DbClient, options: { enabledOnly?: boolean } = {}) {
  return {
    async getPositionByCode(posCode: string) {
      return (
        (await db.query.positions.findFirst({
          where: {
            posCode,
            isDelete: false,
            ...(options.enabledOnly ? { status: PositionStatus.Enable } : {}),
          },
        })) ?? null
      );
    },
  };
}
