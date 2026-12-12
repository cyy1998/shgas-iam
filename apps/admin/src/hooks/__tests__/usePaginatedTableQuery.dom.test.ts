import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { usePaginatedTableQuery } from "../usePaginatedTableQuery";

const page = { result: [{ id: 1 }], total: 1, canEdit: true };
const failed = { success: false };
const outcomes = [
  {
    name: "response",
    settle: (pending: PromiseWithResolvers<typeof page>) => pending.resolve(page),
  },
  {
    name: "rejection",
    settle: (pending: PromiseWithResolvers<typeof page>) => pending.reject(new Error("late failure")),
  },
];

it("resets pagination, refreshes identical filters and invalidates an in-flight read", async () => {
  const setPageInfo = vi.fn();
  const actionRef = { current: { pageInfo: { current: 1, pageSize: 20 }, setPageInfo } };
  const initialFilters = { text: "staff" };
  const { result, rerender } = renderHook(() => usePaginatedTableQuery({ actionRef, initialFilters }));
  const initialParams = result.current.params;
  rerender();
  expect(result.current.params).toBe(initialParams);

  await act(async () => {
    await result.current.runRequest({}, async () => {
      throw new Error("retry");
    });
  });
  const pending = Promise.withResolvers<typeof page>();
  const onSuccess = vi.fn();
  const request = result.current.runRequest({}, () => pending.promise, { onSuccess });
  act(() => result.current.applyFilters(initialFilters));
  expect(result.current.params).toEqual({ filters: initialFilters, revision: 1 });
  act(() => result.current.applyFilters((filters) => filters));
  expect(result.current.params).toEqual({ filters: initialFilters, revision: 2 });
  expect(result.current.filters).toBe(initialFilters);
  expect(setPageInfo.mock.calls).toEqual([[{ current: 1 }], [{ current: 1 }]]);

  await act(async () => {
    pending.resolve(page);
    expect(await request).toEqual(failed);
  });
  expect(onSuccess).not.toHaveBeenCalled();
  expect(result.current.loadError).toBe("retry");
});

it.each(outcomes)("ignores an older $name even for the same page", async ({ settle }) => {
  const actionRef = { current: { pageInfo: { current: 1, pageSize: 20 } } };
  const { result } = renderHook(() => usePaginatedTableQuery({ actionRef }));
  const pending = Promise.withResolvers<typeof page>();
  const handlers = { onSuccess: vi.fn(), onError: vi.fn() };
  const oldRequest = result.current.runRequest({}, () => pending.promise, handlers);

  await act(async () => {
    await result.current.runRequest({}, async () => {
      throw new Error("latest failure");
    });
    settle(pending);
    expect(await oldRequest).toEqual(failed);
  });
  expect(handlers.onSuccess).not.toHaveBeenCalled();
  expect(handlers.onError).not.toHaveBeenCalled();
  expect(result.current.loadError).toBe("latest failure");
});

it.each(outcomes)("ignores a $name after either pagination value changes", async ({ settle }) => {
  for (const nextPage of [
    { current: 3, pageSize: 20 },
    { current: 2, pageSize: 50 },
  ]) {
    const actionRef = { current: { pageInfo: { current: 2, pageSize: 20 } } };
    const { result, unmount } = renderHook(() => usePaginatedTableQuery({ actionRef }));
    const pending = Promise.withResolvers<typeof page>();
    const handlers = { onSuccess: vi.fn(), onError: vi.fn() };
    const request = result.current.runRequest({ current: 2 }, () => pending.promise, handlers);

    actionRef.current.pageInfo = nextPage;
    await act(async () => {
      settle(pending);
      expect(await request).toEqual(failed);
    });
    expect(handlers.onSuccess).not.toHaveBeenCalled();
    expect(handlers.onError).not.toHaveBeenCalled();
    expect(result.current.loadError).toBeUndefined();
    unmount();
  }
});

it.each([
  { current: 5, total: 41, fallback: 3 },
  { current: 2, total: 3, fallback: 1 },
  { current: 2, total: 0, fallback: 1 },
])("falls back from page $current to $fallback with total $total", async ({ current, total, fallback }) => {
  const setPageInfo = vi.fn();
  const actionRef = { current: { pageInfo: { current, pageSize: 20 }, setPageInfo } };
  const { result } = renderHook(() => usePaginatedTableQuery({ actionRef }));
  const onSuccess = vi.fn();

  await act(async () => {
    await result.current.runRequest({ current }, async () => {
      throw new Error("retry");
    });
  });
  await act(async () => {
    const emptyPage = { result: [], total };
    const response = await result.current.runRequest({ current }, async () => emptyPage, { onSuccess });
    expect(response).toEqual(failed);
    expect(onSuccess).toHaveBeenCalledExactlyOnceWith(emptyPage);
  });
  expect(setPageInfo.mock.calls).toEqual([[{ current: fallback, total }]]);
  expect(result.current.loadError).toBeUndefined();
});

it.each([
  { current: 1, total: 0, rows: [] },
  { current: 1, total: 3, rows: [] },
  { current: 3, total: 41, rows: [] },
  { current: 3, total: 61, rows: [] },
  { current: 3, total: 1, rows: page.result },
])(
  "accepts page $current with total $total and rows $rows without resetting pagination",
  async ({ current, total, rows }) => {
    const setPageInfo = vi.fn();
    const actionRef = { current: { pageInfo: { current, pageSize: 20 }, setPageInfo } };
    const { result } = renderHook(() => usePaginatedTableQuery({ actionRef }));
    const onSuccess = vi.fn();
    const responsePage = { result: rows, total };

    await act(async () => {
      const response = await result.current.runRequest({ current }, async () => responsePage, { onSuccess });
      expect(response).toEqual({ data: rows, total, success: true });
    });
    expect(onSuccess).toHaveBeenCalledExactlyOnceWith(responsePage);
    expect(setPageInfo).not.toHaveBeenCalled();
  },
);

it.each([
  { error: new Error("service unavailable"), message: "service unavailable" },
  { error: "unknown failure", message: "请稍后重试" },
])("reports the current failure and clears it after a successful retry", async ({ error, message }) => {
  const { result } = renderHook(() => usePaginatedTableQuery({ actionRef: { current: null } }));
  const onError = vi.fn();
  const onSuccess = vi.fn<(value: typeof page) => void>();
  const load = vi.fn(async () => page);

  await act(async () => {
    const response = await result.current.runRequest(
      {},
      async () => {
        throw error;
      },
      { onError, onSuccess },
    );
    expect(response).toEqual(failed);
  });
  expect(result.current.loadError).toBe(message);
  expect(onError).toHaveBeenCalledExactlyOnceWith(error, message);
  expect(onSuccess).not.toHaveBeenCalled();

  await act(async () => {
    const response = await result.current.runRequest({}, load, { onError, onSuccess });
    expect(response).toEqual({ data: [{ id: 1 }], total: 1, success: true });
  });
  expect(load).toHaveBeenCalledExactlyOnceWith({ pageNum: 1, pageSize: 20 });
  expect(result.current.loadError).toBeUndefined();
  expect(onSuccess).toHaveBeenCalledExactlyOnceWith(page);
  expect(onError).toHaveBeenCalledTimes(1);
});

it("keeps runRequest stable while using the latest default page size and error mapper", async () => {
  const actionRef = { current: { pageInfo: { current: 1 } } };
  const { result, rerender } = renderHook(
    ({ defaultPageSize, mapError }) => usePaginatedTableQuery({ actionRef, defaultPageSize, mapError }),
    { initialProps: { defaultPageSize: 20, mapError: (_error: unknown) => "初始错误" } },
  );
  const { runRequest } = result.current;
  const mapError = vi.fn((_error: unknown) => "最新错误");
  rerender({ defaultPageSize: 10, mapError });
  expect(result.current.runRequest).toBe(runRequest);
  const error = new Error("request failed");
  const load = vi.fn(async () => {
    throw error;
  });
  const onError = vi.fn();

  await act(async () => {
    expect(await runRequest({}, load, { onError })).toEqual(failed);
  });
  expect(load).toHaveBeenCalledExactlyOnceWith({ pageNum: 1, pageSize: 10 });
  expect(mapError).toHaveBeenCalledExactlyOnceWith(error);
  expect(result.current.loadError).toBe("最新错误");
  expect(onError).toHaveBeenCalledExactlyOnceWith(error, "最新错误");
});

it.each(outcomes)("silences a $name after unmount", async ({ settle }) => {
  const actionRef = { current: { pageInfo: { current: 1, pageSize: 20 } } };
  const { result, unmount } = renderHook(() => usePaginatedTableQuery({ actionRef }));
  const pending = Promise.withResolvers<typeof page>();
  const handlers = { onSuccess: vi.fn(), onError: vi.fn() };
  const request = result.current.runRequest({}, () => pending.promise, handlers);

  unmount();
  settle(pending);
  expect(await request).toEqual(failed);
  expect(handlers.onSuccess).not.toHaveBeenCalled();
  expect(handlers.onError).not.toHaveBeenCalled();
});

it("forwards the reload promise", () => {
  const reloading = Promise.resolve();
  const reload = vi.fn(() => reloading);
  const { result } = renderHook(() => usePaginatedTableQuery({ actionRef: { current: { reload } } }));

  expect(result.current.reload()).toBe(reloading);
  expect(reload).toHaveBeenCalledExactlyOnceWith();
});
