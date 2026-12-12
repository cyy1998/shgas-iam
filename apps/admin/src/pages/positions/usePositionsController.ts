import { useKeyedLock } from "@admin/hooks/useKeyedLock";
import { usePaginatedTableQuery } from "@admin/hooks/usePaginatedTableQuery";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import {
  deletePosition,
  getPosition,
  type PositionDetailVo,
  type PositionVo,
  searchPositions,
  updatePositionStatus,
} from "@admin/services/position";
import type { ActionType } from "@ant-design/pro-components";
import { Modal, message } from "antd";
import { useRef, useState } from "react";

type PositionFilters = { text?: string };
type PositionOpenRequest = { posCode: string; mode: "details" | "edit" };

export function usePositionsController() {
  const actionRef = useRef<ActionType>(undefined);
  const {
    params: filterRequest,
    applyFilters,
    loadError,
    reload,
    runRequest,
  } = usePaginatedTableQuery<PositionFilters>({
    actionRef,
  });
  const openRequests = useRequestSequence();
  const statusLock = useKeyedLock<string>();

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<PositionDetailVo | null>(null);
  const [detail, setDetail] = useState<PositionDetailVo | null>(null);
  const [loadingPosition, setLoadingPosition] = useState<PositionOpenRequest | null>(null);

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
          reload();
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
        await reload();
      } catch {
        message.warning("操作已完成，但列表刷新失败");
      }
    } finally {
      release();
    }
  };

  const requestPositions = ({
    current,
    pageSize,
    filters: { text },
  }: {
    current?: number;
    pageSize?: number;
    filters: PositionFilters;
  }) =>
    runRequest({ current, pageSize }, (page) =>
      searchPositions({
        ...page,
        conditions: {
          fuzzyConditions: text ? { text } : {},
          exactConditions: {},
        },
      }),
    );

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
    reload,
    detail,
    closeDetail,
    openCreate,
    form: { open: modalOpen, initialValues: editing, onOpenChange: changeFormOpen, afterClose: clearClosedForm },
    rowActions: { isOpening, openPosition, isChangingStatus: statusLock.isLocked, onStatusChange, onDelete },
  };
}
