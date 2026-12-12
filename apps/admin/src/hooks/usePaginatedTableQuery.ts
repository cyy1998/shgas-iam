import { type SetStateAction, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useRequestSequence } from "./useRequestSequence";

export type PaginatedTableAction = {
  pageInfo?: { current?: number; pageSize?: number; total?: number };
  setPageInfo?: (info: { current: number; total?: number }) => void;
  reload?: (resetPageIndex?: boolean) => Promise<void> | void;
};

export type PaginatedTableActionRef = {
  readonly current?: PaginatedTableAction | null;
};

type PageParams = { current?: number; pageSize?: number };
type PageInput = { pageNum: number; pageSize: number };
type PageResult = { result: unknown[]; total: number };

type InitialFiltersOption<TFilters extends object> =
  Record<string, never> extends TFilters ? { initialFilters?: TFilters } : { initialFilters: TFilters };

type PaginatedTableQueryOptions<TFilters extends object> = {
  actionRef: PaginatedTableActionRef;
  defaultPageSize?: number;
  mapError?: (error: unknown) => string;
} & InitialFiltersOption<TFilters>;

function defaultMapError(error: unknown) {
  return error instanceof Error ? error.message : "请稍后重试";
}

export function usePaginatedTableQuery<TFilters extends object = Record<string, never>>(
  options: PaginatedTableQueryOptions<TFilters>,
) {
  const { actionRef, defaultPageSize = 20, mapError = defaultMapError } = options;
  const tableRequests = useRequestSequence();
  const [params, setParams] = useState<{ filters: TFilters; revision: number }>(() => ({
    filters: options.initialFilters ?? ({} as TFilters),
    revision: 0,
  }));
  const [loadError, setLoadError] = useState<string>();
  const requestOptions = useRef({ defaultPageSize, mapError });
  useLayoutEffect(() => {
    requestOptions.current = { defaultPageSize, mapError };
  }, [defaultPageSize, mapError]);

  const applyFilters = useCallback(
    (next: SetStateAction<TFilters>) => {
      tableRequests.invalidate();
      actionRef.current?.setPageInfo?.({ current: 1 });
      setParams(({ filters, revision }) => ({
        filters: typeof next === "function" ? next(filters) : next,
        revision: revision + 1,
      }));
    },
    [actionRef, tableRequests],
  );

  const reload = useCallback(() => actionRef.current?.reload?.(), [actionRef]);

  const runRequest = useCallback(
    async <TPage extends PageResult>(
      pagination: PageParams,
      load: (page: PageInput) => Promise<TPage>,
      handlers?: { onSuccess?: (page: TPage) => void; onError?: (error: unknown, mappedError: string) => void },
    ): Promise<{ data?: TPage["result"]; total?: number; success: boolean }> => {
      const current = pagination.current ?? 1;
      const pageSize = pagination.pageSize ?? requestOptions.current.defaultPageSize;
      const request = tableRequests.start();
      const isCurrentPageRequest = () => {
        const page = actionRef.current?.pageInfo;
        return (
          request.isCurrent() &&
          (page?.current === undefined || page.current === current) &&
          (page?.pageSize === undefined || page.pageSize === pageSize)
        );
      };

      let page: TPage;
      try {
        page = await load({ pageNum: current, pageSize });
      } catch (error) {
        if (!isCurrentPageRequest()) return { success: false };
        const mapped = requestOptions.current.mapError(error);
        setLoadError(mapped);
        handlers?.onError?.(error, mapped);
        return { success: false };
      }

      if (!isCurrentPageRequest()) return { success: false };
      setLoadError(undefined);
      handlers?.onSuccess?.(page);
      if (page.result.length === 0 && current > 1) {
        const fallback = page.total > 0 ? Math.max(1, Math.ceil(page.total / pageSize)) : 1;
        if (fallback < current) {
          actionRef.current?.setPageInfo?.({ current: fallback, total: page.total });
          return { success: false };
        }
      }

      return { data: page.result, total: page.total, success: true };
    },
    [actionRef, tableRequests],
  );

  return {
    filters: params.filters,
    params,
    applyFilters,
    loadError,
    reload,
    runRequest,
  };
}
