import type { SqlSession } from "@backend/platform/unit-of-work";
import { PositionStatus } from "@iam/contracts-core";

export async function findPositionByCode(
  db: Pick<SqlSession, "query">,
  posCode: string,
  options: { enabledOnly?: boolean } = {},
) {
  return (
    (await db.query.positions.findFirst({
      where: {
        posCode,
        isDelete: false,
        ...(options.enabledOnly ? { status: PositionStatus.Enable } : {}),
      },
    })) ?? null
  );
}
