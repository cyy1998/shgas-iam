import {
  buildUserScope,
  type ConditionDraft,
  userScope as emptyUserScope,
  fieldDraft,
  readDraft,
  validateDraft,
} from "@admin/domain/client-admission";
import { useOrganizationResponsibilityTypes } from "@admin/features/organization-responsibility/useOrganizationResponsibilityTypes";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import {
  type ClientAdmissionDetail,
  type ClientAdmissionPolicy,
  type ClientAdmissionPreview,
  getAdmissionFailure,
  getClientAdmissionDetail,
  previewClientAdmission,
  saveClientAdmission,
  setClientAdmissionEnabled,
} from "@admin/services/client-admission";
import { searchUsers } from "@admin/services/user";
import { message } from "antd";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type UserOption = { label: string; value: number };

export function useClientAdmissionController({
  clientCode,
  onDirtyChange,
}: {
  clientCode: string;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const [policy, setPolicy] = useState<ClientAdmissionPolicy>();
  const [allowedActions, setAllowedActions] = useState<ClientAdmissionDetail["allowedActions"]>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [draft, setDraft] = useState<ConditionDraft>(() => fieldDraft(emptyUserScope));
  const { types, error: typesError, reload: reloadTypes } = useOrganizationResponsibilityTypes();
  const userScope = useMemo(() => buildUserScope(types), [types]);
  const [savedDraft, setSavedDraft] = useState(draft);
  const [busy, setBusy] = useState(false);
  const [selectedUser, setSelectedUser] = useState<UserOption>();
  const [options, setOptions] = useState<UserOption[]>([]);
  const [searchKeyword, setSearchKeyword] = useState("");
  const [searching, setSearching] = useState(false);
  const [result, setResult] = useState<ClientAdmissionPreview>();
  const [operationNotice, setOperationNotice] = useState<string>();
  const [invalidCondition, setInvalidCondition] = useState(false);
  const userSearchRequests = useRequestSequence();
  const searchTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const detailRequests = useRequestSequence();
  const mounted = useRef(false);

  const receivePolicy = useCallback((value: ClientAdmissionPolicy, preserveDraft: boolean) => {
    setPolicy(value);
    const received = value.filter === null ? fieldDraft(emptyUserScope) : readDraft(value.filter);
    setSavedDraft(received);
    if (!preserveDraft) {
      setDraft(received);
      setInvalidCondition(false);
    }
  }, []);
  const load = useCallback(
    async (preserveDraft = false) => {
      if (!mounted.current) return;
      const request = detailRequests.start();
      setAllowedActions(undefined);
      try {
        const detail = await getClientAdmissionDetail(clientCode);
        if (!request.isCurrent()) return;
        receivePolicy(detail, preserveDraft);
        setAllowedActions(detail.allowedActions);
        setLoadFailed(false);
      } catch {
        if (request.isCurrent()) setLoadFailed(true);
      }
    },
    [clientCode, detailRequests, receivePolicy],
  );
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      detailRequests.invalidate();
      userSearchRequests.invalidate();
      clearTimeout(searchTimer.current);
    };
  }, [load, detailRequests, userSearchRequests]);

  const { filter, issue } = useMemo(() => validateDraft(draft, userScope), [draft, userScope]);
  const dirty = filter === undefined ? draft !== savedDraft : JSON.stringify(filter) !== JSON.stringify(policy?.filter);
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  function findUsers(text: string) {
    const request = userSearchRequests.start();
    clearTimeout(searchTimer.current);
    const keyword = text.trim();
    setSearchKeyword(keyword);
    setSearching(keyword !== "");
    if (!keyword) {
      setOptions([]);
      return;
    }
    searchTimer.current = setTimeout(async () => {
      try {
        const response = await searchUsers({
          pageNum: 1,
          pageSize: 20,
          conditions: { fuzzyConditions: { text: keyword }, exactConditions: {} },
        });
        if (!request.isCurrent()) return;
        setOptions(response.result.map(({ id, username, name }) => ({ value: id, label: `${name} (${username})` })));
      } catch {
        if (request.isCurrent()) message.error("用户搜索失败，请重试。");
      } finally {
        if (request.isCurrent()) setSearching(false);
      }
    }, 300);
  }

  async function mutate(kind: "save" | "setEnabled", action: () => Promise<void>) {
    setBusy(true);
    setOperationNotice(undefined);
    let preserveDraft = false;
    try {
      await action();
    } catch (error) {
      preserveDraft = dirty;
      const failure = getAdmissionFailure(error);
      if (failure === "invalid-input" && kind === "save") setInvalidCondition(true);
      else if (failure === "invalid-input") setOperationNotice("开启准入策略前须保存有效条件。");
      else if (failure === "rejected") setOperationNotice("准入策略操作已被拒绝，请检查权限与应用状态。");
      else if (failure === "unavailable") setOperationNotice("准入策略服务暂时不可用，请稍后重试。");
      else setOperationNotice("操作结果未确认，请核对已保存的条件和状态后再操作。");
    } finally {
      await load(preserveDraft);
      setBusy(false);
    }
  }

  function save() {
    if (!allowedActions?.save || filter === undefined) return;
    return mutate("save", async () => {
      const saved = await saveClientAdmission(clientCode, filter);
      receivePolicy(saved.result, false);
      setResult(undefined);
      message.success(saved.changed ? "准入条件已保存" : "准入条件无需修改");
    });
  }

  function setEnabled(enabled: boolean) {
    if (!allowedActions?.setEnabled) return;
    return mutate("setEnabled", async () => {
      const updated = await setClientAdmissionEnabled(clientCode, enabled);
      setResult(undefined);
      const status = updated.result.enabled ? "已开启" : "已关闭";
      message.success(updated.changed ? `准入策略${status}` : `准入策略当前${status}`);
    });
  }

  async function preview() {
    if (!allowedActions?.preview || filter === undefined || !selectedUser) return;
    setBusy(true);
    setResult(undefined);
    setOperationNotice(undefined);
    try {
      const tested = await previewClientAdmission(clientCode, {
        userId: selectedUser.value,
        filter,
      });
      setResult(tested.status);
    } catch (error) {
      const failure = getAdmissionFailure(error);
      await load(dirty);
      if (failure === "invalid-input") setInvalidCondition(true);
      else if (failure === "rejected") setOperationNotice("试算请求已被拒绝，请检查权限与应用状态。");
      else if (failure === "unavailable") setOperationNotice("试算服务暂时不可用，请稍后重试。");
      else setOperationNotice("未收到试算结果，请稍后重新试算。");
    } finally {
      setBusy(false);
    }
  }

  async function reload() {
    setBusy(true);
    setOperationNotice(undefined);
    setResult(undefined);
    try {
      await load(dirty);
    } finally {
      setBusy(false);
    }
  }

  function changeDraft(updated: ConditionDraft) {
    setDraft(updated);
    setResult(undefined);
    setInvalidCondition(false);
  }

  function selectUser(value: UserOption | undefined) {
    findUsers("");
    setSelectedUser(value);
    setResult(undefined);
  }

  return {
    policy,
    allowedActions,
    loadFailed,
    draft,
    userScope,
    typesError,
    reloadTypes,
    busy,
    result,
    operationNotice,
    invalidCondition,
    issue,
    hasValidFilter: filter !== undefined,
    dirty,
    userSearch: { selectedUser, options, searchKeyword, searching, findUsers, selectUser },
    changeDraft,
    save,
    setEnabled,
    preview,
    reload,
  };
}
