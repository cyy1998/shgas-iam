import { resetTableToFirstPage, resolveEmptyPageFallback } from "@admin/utils/table-pagination";
import { expect, it, vi } from "vitest";

it("finds the last remaining page when deletion empties a later page", () => {
  expect(resolveEmptyPageFallback({ current: 5, pageSize: 20, total: 41, itemCount: 0 })).toBe(3);
  expect(resolveEmptyPageFallback({ current: 2, pageSize: 20, total: 1, itemCount: 0 })).toBe(1);
});

it.each([
  { current: 1, total: 12, itemCount: 0 },
  { current: 2, total: 0, itemCount: 0 },
  { current: 2, total: 24, itemCount: 4 },
  { total: 12, itemCount: 0 },
])("leaves the page alone when there is no later empty page to recover: %o", (input) => {
  expect(resolveEmptyPageFallback({ ...input, pageSize: 20 })).toBeNull();
});

it("resets the table to page one and accepts an unmounted table", () => {
  const setPageInfo = vi.fn();
  resetTableToFirstPage({ current: { setPageInfo } });
  expect(setPageInfo).toHaveBeenCalledWith({ current: 1 });
  resetTableToFirstPage({ current: null });
});
