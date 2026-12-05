import { z } from "zod";

export const PaginationQuerySchema = z.object({
  conditions: z.unknown(),
  pageNum: z.int().positive().default(1),
  pageSize: z.int().positive().default(10),
});

export const PaginationResultSchema = z.object({
  result: z.array(z.unknown()),
  total: z.int().nonnegative(),
  pageNum: z.int().positive().default(1),
  pageSize: z.int().positive().default(10),
  pages: z.int().nonnegative(),
});

export function createPageResultSchema<T extends z.ZodTypeAny>(dataSchema: T) {
  return z.object({
    result: dataSchema,
    total: z.int().nonnegative(),
    pageNum: z.int().positive().default(1),
    pageSize: z.int().positive().default(10),
    pages: z.int().nonnegative(),
  });
}

export function createPageQuerySchema<T extends z.ZodTypeAny>(dataSchema: T) {
  return z.object({
    conditions: dataSchema,
    pageNum: z.int().positive().default(1),
    pageSize: z.int().positive().default(10),
  });
}

export function createPageResult<T>({
  result,
  total,
  pageNum,
  pageSize,
}: {
  result: T[];
  total: number;
  pageNum: number;
  pageSize: number;
}) {
  return { result, total, pageNum, pageSize, pages: total === 0 ? 0 : Math.ceil(total / pageSize) };
}
