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
