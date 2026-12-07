export function resolveEmptyPageFallback({
  current = 1,
  pageSize = 20,
  total,
  itemCount,
}: {
  current?: number;
  pageSize?: number;
  total: number;
  itemCount: number;
}): number | null {
  if (current <= 1 || pageSize <= 0 || itemCount !== 0 || total <= 0) return null;
  return Math.max(1, Math.ceil(total / pageSize));
}

export function resetTableToFirstPage(actionRef: {
  current?: { setPageInfo?: (info: { current: number }) => void } | null;
}): void {
  actionRef.current?.setPageInfo?.({ current: 1 });
}
