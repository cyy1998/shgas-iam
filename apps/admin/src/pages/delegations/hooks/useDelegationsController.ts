import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import { useSingleFlight } from "@admin/hooks/useSingleFlight";
import {
  type DelegationSearchInput,
  type DelegationVo,
  DelegationWriteUnconfirmedError,
  searchDelegations,
  updateDelegation,
} from "@admin/services/delegation";
import { ClientDelegationStatus } from "@iam/contracts-core";
import { Form, type FormInstance, message } from "antd";
import dayjs, { type Dayjs } from "dayjs";
import { useCallback, useEffect, useState } from "react";
import type { DelegationFormValues } from "../components/DelegationFormModal";
import { type BusinessState, matchesState } from "../delegation-status";

export type DelegationFilters = {
  delegator?: string;
  delegatee?: string;
  clientId?: number;
  orgCode?: string;
  businessState?: BusinessState;
  startTime?: Dayjs;
  endTime?: Dayjs;
};

export function useDelegationsController(filterForm: FormInstance<DelegationFilters>) {
  const [form] = Form.useForm<DelegationFormValues>();
  const [rows, setRows] = useState<DelegationVo[]>([]);
  const [loading, setLoading] = useState(false);
  const { active: saving, tryAcquire } = useSingleFlight();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<DelegationVo>();
  const [warning, setWarning] = useState<string>();
  const [error, setError] = useState<string>();
  const [observedAt, setObservedAt] = useState(Date.now());
  const [businessState, setBusinessState] = useState<BusinessState>();
  const listRequests = useRequestSequence();
  const load = useCallback(async () => {
    const request = listRequests.start();
    const values = filterForm.getFieldsValue(true);
    const query: DelegationSearchInput = {
      ...(values.delegator ? { delegatorUsernames: [values.delegator] } : {}),
      ...(values.delegatee ? { delegateeUsernames: [values.delegatee] } : {}),
      ...(values.clientId ? { clientIds: [values.clientId] } : {}),
      ...(values.orgCode ? { orgCodes: [values.orgCode] } : {}),
      ...(values.startTime ? { startTime: values.startTime.startOf("minute").toDate() } : {}),
      ...(values.endTime ? { endTime: values.endTime.startOf("minute").toDate() } : {}),
      ...(values.businessState
        ? {
            statuses:
              values.businessState === "ended"
                ? [ClientDelegationStatus.Disable]
                : values.businessState === "paused"
                  ? [ClientDelegationStatus.Pause]
                  : values.businessState === "active"
                    ? [ClientDelegationStatus.Enable]
                    : [ClientDelegationStatus.Enable, ClientDelegationStatus.Pause],
          }
        : {}),
    };
    setLoading(true);
    setError(undefined);
    try {
      const result = await searchDelegations(query);
      if (request.isCurrent()) {
        setRows(result);
        setObservedAt(Date.now());
        setBusinessState(values.businessState);
      }
    } catch (failure) {
      if (request.isCurrent()) {
        setError(failure instanceof Error ? failure.message : "查询失败");
        setRows([]);
      }
    } finally {
      if (request.isCurrent()) setLoading(false);
    }
  }, [filterForm, listRequests]);
  useEffect(() => {
    void load();
    return () => {
      listRequests.invalidate();
    };
  }, [load, listRequests]);
  useEffect(() => {
    const timer = window.setInterval(() => setObservedAt(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const handleWriteFailure = (cause: unknown) => {
    if (cause instanceof DelegationWriteUnconfirmedError) {
      setWarning(cause.message);
      setOpen(false);
    } else message.error(cause instanceof Error ? cause.message : "操作失败");
    void load();
  };
  const refresh = () => {
    setWarning(undefined);
    void load();
  };
  const changeStatus = async (row: DelegationVo, status: ClientDelegationStatus) => {
    const release = tryAcquire();
    if (!release) return;
    try {
      const outcome = await updateDelegation(row.id, { status });
      setWarning(undefined);
      message.success(outcome.changed ? "委托已更新" : "无需修改");
      await load();
    } catch (cause) {
      handleWriteFailure(cause);
    } finally {
      release();
    }
  };
  const openEditor = (row?: DelegationVo) => {
    setEditing(row);
    form.resetFields();
    if (row)
      form.setFieldsValue({
        startTime: dayjs(row.startTime),
        endTime: dayjs(row.endTime),
        description: row.description ?? "",
      });
    setOpen(true);
  };
  const finishEditorSave = async (changed: boolean) => {
    setWarning(undefined);
    message.success(changed ? (editing ? "委托已更新" : "委托已创建") : "无需修改");
    setOpen(false);
    await load();
  };

  return {
    rows: rows.filter((row) => !businessState || matchesState(row, businessState, observedAt)),
    observedAt,
    loading,
    saving,
    warning,
    error,
    load,
    refresh,
    dismissWarning: () => setWarning(undefined),
    changeStatus,
    openEditor,
    editor: {
      form,
      open,
      editing,
      saving,
      tryAcquire,
      onClose: () => setOpen(false),
      onSaved: finishEditorSave,
      onWriteError: handleWriteFailure,
    },
  };
}
