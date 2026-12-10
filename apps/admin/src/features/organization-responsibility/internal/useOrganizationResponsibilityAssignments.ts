import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import {
  endOrganizationResponsibilityAssignment,
  getOrganizationResponsibilityAssignment,
  isOrganizationResponsibilityAccessLostError,
  type OrganizationResponsibilityAssignmentView,
  pauseOrganizationResponsibilityAssignment,
  resumeOrganizationResponsibilityAssignment,
  searchOrganizationResponsibilityAssignments,
} from "@admin/services/organization-responsibility";
import {
  ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS,
  type OrganizationResponsibilityAssignmentLifecycleCommand,
} from "@iam/contracts-directory";
import { message } from "antd";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { assignmentMatchesFilters, buildAssignmentListState, buildAssignmentSearchQuery } from "./assignment-query";
import type { AssignmentFilters, AssignmentFilterValues, AssignmentHost, AssignmentListState } from "./types";

const PAGE_SIZE = 20;

const lifecycleCommandHandlers = {
  [ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.Pause]: {
    mutate: pauseOrganizationResponsibilityAssignment,
    successMessage: "责任任命已暂停",
  },
  [ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.Resume]: {
    mutate: resumeOrganizationResponsibilityAssignment,
    successMessage: "责任任命已恢复",
  },
  [ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.End]: {
    mutate: endOrganizationResponsibilityAssignment,
    successMessage: "责任任命已结束",
  },
} satisfies Record<
  OrganizationResponsibilityAssignmentLifecycleCommand,
  {
    mutate: (input: { id: number }) => Promise<unknown>;
    successMessage: string;
  }
>;

export function useOrganizationResponsibilityAssignments(host: AssignmentHost) {
  const fixedTarget = host.kind === "organization" ? host.targetOrganizationCode : undefined;
  const [localListState, setLocalListState] = useState<AssignmentListState>({
    targetOrganizationCode: fixedTarget,
    lifecycle: "open",
  });
  const listState = host.kind === "global" ? host.state : localListState;
  const {
    targetOrganizationCode,
    employmentId,
    userText,
    typeCode,
    lifecycle,
    pageNum: requestedPage = 1,
    pageSize: requestedPageSize = PAGE_SIZE,
  } = listState;
  const externalAssignmentId = host.kind === "global" ? host.state.assignmentId : undefined;
  const filters = useMemo(
    () => ({ targetOrganizationCode, employmentId, userText, typeCode, lifecycle }),
    [targetOrganizationCode, employmentId, userText, typeCode, lifecycle],
  );
  const filtersRef = useRef<AssignmentFilters | null>(null);
  const [items, setItems] = useState<OrganizationResponsibilityAssignmentView[]>([]);
  const [pagination, setPagination] = useState({
    current: requestedPage,
    pageSize: requestedPageSize,
    total: 0,
  });
  const paginationRef = useRef(pagination);
  const [loading, setLoading] = useState(false);
  const [activeDetailId, setActiveDetailId] = useState<number | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detail, setDetail] = useState<OrganizationResponsibilityAssignmentView | null>(null);
  const [lifecycleLoading, setLifecycleLoading] = useState(false);
  const [auditRevision, setAuditRevision] = useState(0);
  const listRequests = useRequestSequence();
  const detailRequests = useRequestSequence();
  const activeDetailIdRef = useRef<number | null>(null);
  const lifecycleInFlightRef = useRef(false);

  const loadPage = useCallback(
    async (
      pageNum = paginationRef.current.current,
      pageSize = paginationRef.current.pageSize,
      options: { preserveOnError?: boolean } = {},
    ) => {
      const filters = filtersRef.current;
      if (!filters) return;
      const request = listRequests.start();
      setLoading(true);
      try {
        const query = buildAssignmentSearchQuery(filters, pageSize);
        let page = await searchOrganizationResponsibilityAssignments({
          ...query,
          pageNum,
        });
        if (!request.isCurrent()) return;
        const lastPage = Math.max(1, Math.ceil((page.total ?? 0) / pageSize));
        if (pageNum > lastPage) {
          pageNum = lastPage;
          page = await searchOrganizationResponsibilityAssignments({
            ...query,
            pageNum,
          });
        }
        if (!request.isCurrent()) return;
        setItems(page.items);
        paginationRef.current = {
          current: pageNum,
          pageSize,
          total: page.total ?? 0,
        };
        setPagination(paginationRef.current);
      } catch (error) {
        if (!request.isCurrent()) return;
        if (!options.preserveOnError) {
          setItems([]);
          paginationRef.current = { current: pageNum, pageSize, total: 0 };
          setPagination(paginationRef.current);
        }
        message.error(error instanceof Error ? error.message : "加载责任任命失败");
      } finally {
        if (request.isCurrent()) setLoading(false);
      }
    },
    [listRequests],
  );

  const loadDetail = useCallback(
    async (
      id: number,
      options: {
        allowOutOfScope?: boolean;
        preserveCurrent?: boolean;
      } = {},
    ) => {
      const request = detailRequests.start();
      activeDetailIdRef.current = id;
      setActiveDetailId(id);
      if (!options.preserveCurrent) setDetail(null);
      setDetailError(null);
      setDetailLoading(true);
      try {
        const nextDetail = await getOrganizationResponsibilityAssignment({
          ...(fixedTarget ? { orgCode: fixedTarget } : {}),
          id,
        });
        if (!request.isCurrent()) return;
        if (!options.allowOutOfScope && !assignmentMatchesFilters(nextDetail, filters)) {
          throw new Error("任命不属于当前链接筛选范围");
        }
        setDetail(nextDetail);
      } catch (error) {
        if (!request.isCurrent()) return;
        const accessLost = isOrganizationResponsibilityAccessLostError(error);
        if (!options.preserveCurrent || accessLost) setDetail(null);
        const errorMessage = error instanceof Error ? error.message : "加载责任任命详情失败";
        setDetailError(errorMessage);
        message.error(errorMessage);
      } finally {
        if (request.isCurrent()) {
          setDetailLoading(false);
        }
      }
    },
    [detailRequests, filters, fixedTarget],
  );

  useEffect(
    () => () => {
      filtersRef.current = null;
      activeDetailIdRef.current = null;
    },
    [],
  );

  useEffect(() => {
    const filtersChanged = filtersRef.current !== filters;
    filtersRef.current = filters;
    const previous = paginationRef.current;
    if (!filtersChanged && previous.current === requestedPage && previous.pageSize === requestedPageSize) return;
    paginationRef.current = { ...previous, current: requestedPage, pageSize: requestedPageSize };
    setPagination(paginationRef.current);
    void loadPage(requestedPage, requestedPageSize, { preserveOnError: !filtersChanged });
  }, [filters, loadPage, requestedPage, requestedPageSize]);

  const clearDetail = useCallback(() => {
    activeDetailIdRef.current = null;
    detailRequests.invalidate();
    setActiveDetailId(null);
    setDetailLoading(false);
    setDetail(null);
    setDetailError(null);
  }, [detailRequests]);

  useEffect(() => {
    if (externalAssignmentId === undefined) return;
    if (externalAssignmentId === null) clearDetail();
    else void loadDetail(externalAssignmentId);
  }, [clearDetail, externalAssignmentId, loadDetail]);

  const updateList = (nextState: AssignmentListState, assignmentId: number | null = null) => {
    if (host.kind === "global") host.onStateChange({ ...nextState, assignmentId });
    else setLocalListState(nextState);
  };

  const changePage = (current: number, pageSize: number) => {
    const pageNum = pageSize === paginationRef.current.pageSize ? current : 1;
    if (pageNum === requestedPage && pageSize === requestedPageSize) {
      void loadPage(pageNum, pageSize, { preserveOnError: true });
      return;
    }
    updateList({ ...filters, pageNum, pageSize }, activeDetailIdRef.current);
  };

  const applyFilters = (values: AssignmentFilterValues) => {
    clearDetail();
    updateList(buildAssignmentListState(values, fixedTarget, paginationRef.current.pageSize));
  };

  const updateFilters = (values: AssignmentFilterValues) => applyFilters({ ...filters, ...values });

  const resetFilters = () => applyFilters({ lifecycle: "open" });

  const openDetail = (id: number) => {
    if (host.kind === "global") {
      host.onStateChange({
        ...filters,
        assignmentId: id,
        pageNum: paginationRef.current.current,
        pageSize: paginationRef.current.pageSize,
      });
      return;
    }
    void loadDetail(id);
  };

  const closeDetail = () => {
    clearDetail();
    if (host.kind === "global") {
      const { current, pageSize } = paginationRef.current;
      host.onStateChange({ ...filters, assignmentId: null, pageNum: current, pageSize });
    }
  };

  const runLifecycleCommand = async (command: OrganizationResponsibilityAssignmentLifecycleCommand) => {
    if (detail === null || detail.id !== activeDetailIdRef.current || lifecycleInFlightRef.current) return;
    const assignmentId = detail.id;
    const handler = lifecycleCommandHandlers[command];
    lifecycleInFlightRef.current = true;
    setLifecycleLoading(true);
    try {
      const outcome = await handler.mutate({ id: assignmentId });
      if (outcome.changed) message.success(handler.successMessage);
      else message.info("无需修改");
      setAuditRevision((current) => current + 1);
    } catch (error) {
      message.error(error instanceof Error ? error.message : "责任任命操作失败");
    } finally {
      await Promise.all([
        loadPage(undefined, undefined, { preserveOnError: true }),
        activeDetailIdRef.current === assignmentId
          ? loadDetail(assignmentId, { allowOutOfScope: true, preserveCurrent: true })
          : undefined,
      ]);
      lifecycleInFlightRef.current = false;
      setLifecycleLoading(false);
    }
  };

  const reloadList = () => loadPage(undefined, undefined, { preserveOnError: true });

  const retryDetail = () => {
    if (activeDetailId === null) return;
    void loadDetail(activeDetailId, { allowOutOfScope: !!detail, preserveCurrent: !!detail });
  };

  return {
    fixedTarget,
    reloadList,
    reloadFirstPage: () => loadPage(1),
    table: { items, pagination, loading, filters, changePage, updateFilters, resetFilters, openDetail },
    drawer: {
      activeDetailId,
      detail,
      detailLoading,
      detailError,
      lifecycleLoading,
      auditRevision,
      closeDetail,
      retryDetail,
      runLifecycleCommand,
    },
  };
}
