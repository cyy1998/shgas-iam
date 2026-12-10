import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import {
  type DelegationSelectorInput,
  selectDelegationClients,
  selectDelegationOrganizations,
  selectDelegationUsers,
} from "@admin/services/delegation";
import { Select } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";

export default function DelegationObjectSelect({
  kind,
  purpose,
  value,
  onChange,
  id,
  placeholder = "输入名称或编码搜索",
  "aria-label": ariaLabel,
}: {
  kind: "user" | "client" | "organization";
  purpose: DelegationSelectorInput["purpose"];
  value?: string | number;
  onChange?: (value: string | number | undefined) => void;
  id?: string;
  placeholder?: string;
  "aria-label"?: string;
}) {
  const [options, setOptions] = useState<{ value: string | number; label: string }[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const optionRequests = useRequestSequence();
  const searchTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const load = useCallback(
    async (search?: string) => {
      const request = optionRequests.start();
      setLoading(true);
      setFailed(false);
      try {
        const result =
          kind === "user"
            ? (await selectDelegationUsers({ search, purpose })).map((row) => ({
                value: row.username,
                label: `${row.name}（${row.username}）`,
              }))
            : kind === "client"
              ? (await selectDelegationClients({ search, purpose })).map((row) => ({
                  value: row.id,
                  label: `${row.clientName}（${row.clientCode}）`,
                }))
              : (await selectDelegationOrganizations({ search, purpose })).map((row) => ({
                  value: row.orgCode,
                  label: `${row.orgName}（${row.orgCode}）`,
                }));
        if (request.isCurrent()) setOptions(result);
      } catch {
        if (request.isCurrent()) {
          setOptions([]);
          setFailed(true);
        }
      } finally {
        if (request.isCurrent()) setLoading(false);
      }
    },
    [kind, optionRequests, purpose],
  );
  useEffect(() => {
    void load();
    return () => {
      optionRequests.invalidate();
      clearTimeout(searchTimer.current);
    };
  }, [load, optionRequests]);
  return (
    <Select
      id={id}
      aria-label={ariaLabel}
      value={value}
      onChange={onChange}
      options={options}
      loading={loading}
      showSearch={{
        filterOption: false,
        onSearch: (text) => {
          optionRequests.invalidate();
          clearTimeout(searchTimer.current);
          setLoading(true);
          searchTimer.current = setTimeout(() => void load(text), 300);
        },
      }}
      allowClear
      style={{ width: "100%", minWidth: 0 }}
      placeholder={placeholder}
      notFoundContent={failed ? "加载失败，请重新搜索" : undefined}
    />
  );
}
