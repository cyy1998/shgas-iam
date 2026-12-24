import type { Database, SqlSession } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { compactUpdate, firstRow } from "@backend/platform/db/query-utils";
import { employments, POSITION_CODE_UNIQUE_INDEX, positions } from "@backend/platform/db/schema/public";
import { OPEN_EMPLOYMENT_STATUSES } from "@iam/contracts-core";
import { and, count, eq, getTableColumns, inArray } from "drizzle-orm";
import type { PositionCreateValues, PositionFuzzyQueryDto, PositionUpdateValues } from "../admin-schema";
import { PositionCodeExistsError } from "../admin-schema";
import { findPositionByCode } from "../internal-queries";

export function createPositionRepository(db: Database | SqlSession) {
  async function write<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const detail = extractPostgresError(error);
      if (detail?.code === "23505" && detail.constraint === POSITION_CODE_UNIQUE_INDEX) {
        throw new PositionCodeExistsError();
      }
      throw error;
    }
  }
  return {
    getPositionByCode: (posCode: string) => findPositionByCode(db, posCode),
    async lockPositionByCode(posCode: string, purpose: "edit" | "delete" = "delete") {
      return firstRow(
        await db
          .select()
          .from(positions)
          .where(and(eq(positions.posCode, posCode), eq(positions.isDelete, false)))
          .for(purpose === "edit" ? "no key update" : "update"),
      );
    },
    async getPositionDetailByCode(posCode: string) {
      const rows = await db
        .select({
          ...getTableColumns(positions),
          memberNumber: count(employments.id),
        })
        .from(positions)
        .leftJoin(employments, eq(employments.posId, positions.id))
        .where(and(eq(positions.posCode, posCode), eq(positions.isDelete, false)))
        .groupBy(positions.id);
      return firstRow(rows) ?? null;
    },
    async setPosition(positionCreateDto: PositionCreateValues) {
      return write(async () => firstRow(await db.insert(positions).values(positionCreateDto).returning()));
    },
    async searchPositionsFuzzy(positionAdminQueryDto: PositionFuzzyQueryDto) {
      const { exactConditions, fuzzyConditions } = positionAdminQueryDto.conditions;
      const text = fuzzyConditions.text;
      const statuses = exactConditions.statuses;
      if (statuses?.length === 0) {
        return [];
      }

      return await db.query.positions.findMany({
        where: {
          isDelete: false,
          ...(statuses !== undefined ? { status: { in: statuses } } : {}),
          ...(text !== undefined
            ? {
                OR: [{ posName: { ilike: `%${text}%` } }, { posCode: { ilike: `%${text}%` } }],
              }
            : {}),
        },
        with: {
          employments: true,
        },
      });
    },
    async updatePositionByCode(posCode: string, data: PositionUpdateValues) {
      return write(async () =>
        firstRow(
          await db
            .update(positions)
            .set(compactUpdate(data))
            .where(and(eq(positions.posCode, posCode), eq(positions.isDelete, false)))
            .returning(),
        ),
      );
    },
    async softDeletePositionByCode(posCode: string) {
      return firstRow(
        await db
          .update(positions)
          .set({ isDelete: true })
          .where(and(eq(positions.posCode, posCode), eq(positions.isDelete, false)))
          .returning(),
      );
    },
    async hasOpenEmployments(positionId: number) {
      const rows = await db
        .select({ id: employments.id })
        .from(employments)
        .where(
          and(
            eq(employments.isDelete, false),
            inArray(employments.status, OPEN_EMPLOYMENT_STATUSES),
            eq(employments.posId, positionId),
          ),
        )
        .limit(1);
      return rows.length > 0;
    },
  };
}

export type PositionRepository = ReturnType<typeof createPositionRepository>;
