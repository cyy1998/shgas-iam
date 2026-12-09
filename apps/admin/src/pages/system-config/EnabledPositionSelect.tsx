import { searchPositions } from "@admin/services/position";
import { PositionStatus } from "@iam/contracts-core";
import { Flex, Select, type SelectProps, Typography } from "antd";
import { useEffect, useState } from "react";

type PositionOption = { value: string; label: string };
type PositionQuery = { keyword: string };
type SearchResult = { query: PositionQuery; options: PositionOption[]; failed: boolean };
type Props = Pick<SelectProps<string, PositionOption>, "id" | "value" | "onChange"> & { savedCode: string };

export default function EnabledPositionSelect({ savedCode, value, onChange, ...props }: Props) {
  const [query, setQuery] = useState<PositionQuery>({ keyword: "" });
  const [result, setResult] = useState<SearchResult>();
  const [selected, setSelected] = useState<PositionOption>();

  function search(text: string) {
    const keyword = text.trim();
    setQuery((current) => (current.keyword === keyword ? current : { keyword }));
  }

  useEffect(() => {
    const { keyword } = query;
    let active = true;
    const timer = window.setTimeout(
      async () => {
        try {
          const { result } = await searchPositions({
            pageNum: 1,
            pageSize: 50,
            conditions: {
              fuzzyConditions: keyword ? { text: keyword } : {},
              exactConditions: { statuses: [PositionStatus.Enable] },
            },
          });
          if (active) {
            setResult({
              query,
              options: result.map(({ posCode, posName }) => ({ value: posCode, label: `${posName}（${posCode}）` })),
              failed: false,
            });
          }
        } catch {
          if (active) setResult({ query, options: [], failed: true });
        }
      },
      keyword ? 180 : 0,
    );
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query]);

  const currentResult = result?.query === query ? result : undefined;
  const options = new Map(currentResult?.options.map((option) => [option.value, option]));
  if (!options.has(savedCode)) options.set(savedCode, { value: savedCode, label: `${savedCode}（当前配置）` });
  if (value && !options.has(value)) {
    options.set(value, selected?.value === value ? selected : { value, label: value });
  }

  return (
    <Flex vertical gap="small">
      <Select<string, PositionOption>
        {...props}
        value={value}
        onChange={(next, option) => {
          setSelected(Array.isArray(option) ? undefined : option);
          search("");
          onChange?.(next, option);
        }}
        loading={!currentResult}
        options={[...options.values()]}
        placeholder="搜索已启用的岗位"
        showSearch={{ filterOption: false, onSearch: search }}
      />
      {currentResult?.failed && (
        <Typography.Text type="danger">
          岗位加载失败。 <Typography.Link onClick={() => setQuery({ ...query })}>重试</Typography.Link>
        </Typography.Text>
      )}
    </Flex>
  );
}
