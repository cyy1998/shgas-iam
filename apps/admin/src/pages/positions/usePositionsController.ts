import { useKeyedLock } from "@admin/hooks/useKeyedLock";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import {
  deletePosition,
  getPosition,
  type PositionDetailVo,
  type PositionVo,
  searchPositions,
  updatePositionStatus,
} from "@admin/services/position";
import { resetTableToFirstPage, resolveEmptyPageFallback } from "@admin/utils/table-pagination";
import type { ActionType } from "@ant-design/pro-components";
import { Modal, message } from "antd";
import { useRef, useState } from "react";

type PositionFilters = { text?: string };
type PositionOpenRequest = { posCode: string; mode: "details" | "edit" };

export function usePositionsController() {
  const actionRef = useRef<ActionType>(undefined);
  const tableRequests = useRequestSequence();
  const openRequests = useRequestSequence();
  const statusLock = useKeyedLock<string>();

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<PositionDetailVo | null>(null);
  const [detail, setDetail] = useState<PositionDetailVo | null>(null);
  const [loadingPosition, setLoadingPosition] = useState<PositionOpenRequest | null>(null);
  const [filterRequest, setFilterRequest] = useState<{ filters: PositionFilters; revision: number }>({
    filters: {},
    revision: 0,
  });
  const [loadError, setLoadError] = useState<string>();

  const applyFilters = (filters: PositionFilters) => {
    tableRequests.invalidate();
    resetTableToFirstPage(actionRef);
    setFilterRequest(({ revision }) => ({ filters, revision: revision + 1 }));
  };

  const handleError = (err: unknown) => {
    message.error(err instanceof Error ? err.message : "操作失败");
  };

  const cancelPositionRequest = () => {
    openRequests.invalidate();
    setLoadingPosition(null);
  };

  const isOpening = (posCode: string, mode: PositionOpenRequest["mode"]) =>
    loadingPosition?.posCode === posCode && loadingPosition.mode === mode;

  const openPosition = async (posCode: string, mode: PositionOpenRequest["mode"]) => {
    if (isOpening(posCode, mode)) return;
    const request = openRequests.start();
    setLoadingPosition({ posCode, mode });
    try {
      const position = await getPosition(posCode);
      if (!request.isCurrent()) return;
      if (mode === "edit") {
        setEditing(position);
        setModalOpen(true);
      } else {
        setDetail(position);
      }
    } catch (error) {
      if (request.isCurrent()) handleError(error);
    } finally {
      if (request.isCurrent()) setLoadingPosition(null);
    }
  };

  const onDelete = (row: PositionVo) => {
    Modal.confirm({
      title: `删除岗位 ${row.posName}？`,
      content: "软删除后不会出现在列表中，如需恢复请联系管理员。",
      okType: "danger",
      onOk: async () => {
        try {
          const outcome = await deletePosition(row.posCode);
          message.success(outcome.changed ? "已删除" : "无需修改");
          actionRef.current?.reload();
        } catch (err) {
          handleError(err);
        }
      },
    });
  };

  const onStatusChange = async (row: PositionVo, status: number) => {
    const release = statusLock.tryAcquire(row.posCode);
    if (!release) return;
    try {
      try {
        const outcome = await updatePositionStatus(row.posCode, status);
        message.success(outcome.changed ? "状态已更新" : "无需修改");
      } catch (err) {
        handleError(err);
        return;
      }
      try {
        await actionRef.current?.reload();
      } catch {
        message.warning("操作已完成，但列表刷新失败");
      }
    } finally {
      release();
    }
  };

  const requestPositions = async ({
    current = 1,
    pageSize = 20,
    filters: { text },
  }: {
    current?: number;
    pageSize?: number;
    filters: PositionFilters;
  }) => {
    const request = tableRequests.start();
    const isCurrentPageRequest = () => {
      const page = actionRef.current?.pageInfo;
      return request.isCurrent() && page?.current === current && page.pageSize === pageSize;
    };
    try {
      const data = await searchPositions({
        pageNum: current,
        pageSize,
        conditions: {
          fuzzyConditions: text ? { text } : {},
          exactConditions: {},
        },
      });
      if (!isCurrentPageRequest()) return { success: false };
      const lastPage = resolveEmptyPageFallback({
        current,
        pageSize,
        total: data.total,
        itemCount: data.result.length,
      });
      if (lastPage !== null && lastPage < current) {
        actionRef.current?.setPageInfo?.({ current: lastPage });
        return { success: false };
      }
      setLoadError(undefined);
      return {
        data: data.result,
        total: data.total,
        success: true,
      };
    } catch (err) {
      if (!isCurrentPageRequest()) return { success: false };
      setLoadError(err instanceof Error ? err.message : "请稍后重试");
      return { data: [], total: 0, success: false };
    }
  };

  const openCreate = () => {
    cancelPositionRequest();
    setEditing(null);
    setModalOpen(true);
  };

  const closeDetail = () => {
    cancelPositionRequest();
    setDetail(null);
  };

  const changeFormOpen = (open: boolean) => {
    if (!open) cancelPositionRequest();
    setModalOpen(open);
  };

  const clearClosedForm = () => {
    if (!modalOpen) setEditing(null);
  };

  return {
    actionRef,
    filterRequest,
    applyFilters,
    requestPositions,
    loadError,
    reload: () => actionRef.current?.reload(),
    detail,
    closeDetail,
    openCreate,
    form: { open: modalOpen, initialValues: editing, onOpenChange: changeFormOpen, afterClose: clearClosedForm },
    rowActions: { isOpening, openPosition, isChangingStatus: statusLock.isLocked, onStatusChange, onDelete },
  };
}
