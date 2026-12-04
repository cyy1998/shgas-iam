import type { DbClient } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { compactUpdate, firstRow } from "@backend/platform/db/query-utils";
import { employments, positions } from "@backend/platform/db/schema/public";
import { PositionCodeExistsError } from "@backend/surfaces/admin/services/position/contracts";
import { OPEN_EMPLOYMENT_STATUSES } from "@iam/contracts-core";
import { and, count, eq, getTableColumns, inArray } from "drizzle-orm";
import type { PositionCreateValues, PositionFuzzyQueryDto, PositionUpdateValues } from "./position.type";

export function createPositionRepository(db: DbClient) {
  async function write<T>(operation: () => Promise<T>, conflictMessage: string): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const detail = extractPostgresError(error);
      if (
        detail?.code === "23505" &&
        (detail.constraint === "position_post_code_unique" || detail.constraint === "position_post_code_key")
      ) {
        throw new PositionCodeExistsError(conflictMessage);
      }
      throw error;
    }
  }
  return {
    async lockPositionByCode(posCode: string) {
      return firstRow(
        await db
          .select()
          .from(positions)
          .where(and(eq(positions.posCode, posCode), eq(positions.isDelete, false)))
          .for("update"),
      );
    },
    async getPositionByCode(posCode: string) {
      return (
        (await db.query.positions.findFirst({
          where: { posCode, isDelete: false },
        })) ?? null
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
      return write(
        async () => firstRow(await db.insert(positions).values(positionCreateDto).returning()),
        "重复岗位code代码",
      );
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
      return write(
        async () =>
          firstRow(
            await db
              .update(positions)
              .set(compactUpdate(data))
              .where(and(eq(positions.posCode, posCode), eq(positions.isDelete, false)))
              .returning(),
          ),
        "重命名岗位编码失败：岗位编码已存在",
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
    async countOpenEmploymentsByPosCode(posCode: string) {
      const rows = await db
        .select({ value: count() })
        .from(employments)
        .innerJoin(positions, eq(employments.posId, positions.id))
        .where(
          and(
            eq(employments.isDelete, false),
            inArray(employments.status, OPEN_EMPLOYMENT_STATUSES),
            eq(positions.posCode, posCode),
            eq(positions.isDelete, false),
          ),
        );
      return firstRow(rows)?.value ?? 0;
    },
  };
}

export type PositionRepository = ReturnType<typeof createPositionRepository>;
