import StatusTag from "@admin/components/StatusTag";
import { type OrganizationVo, searchOrganizations } from "@admin/services/organization";
import { Alert, Button, Empty, Input, List, Spin } from "antd";
import { useEffect, useState } from "react";
import styles from "../OrganizationsPage.module.less";

type Props = {
  onSelect: (orgCode: string) => void;
};

export default function OrgSearchPanel({ onSelect }: Props) {
  const [keyword, setKeyword] = useState("");
  const [retryCount, setRetryCount] = useState(0);
  const text = keyword.trim();

  return (
    <div>
      <Input.Search
        aria-label="搜索组织名称或编码"
        placeholder="搜索组织名称或编码"
        allowClear
        value={keyword}
        onChange={(e) => {
          const next = e.target.value;
          setKeyword(next);
          if (next.trim() !== text) setRetryCount(0);
        }}
      />
      {text ? (
        <OrgSearchResults
          key={`${text}:${retryCount}`}
          text={text}
          immediate={retryCount > 0}
          onRetry={() => setRetryCount((current) => current + 1)}
          onSelect={(orgCode) => {
            onSelect(orgCode);
            setKeyword("");
            setRetryCount(0);
          }}
        />
      ) : null}
    </div>
  );
}

type ResultsProps = {
  text: string;
  immediate: boolean;
  onRetry: () => void;
  onSelect: (orgCode: string) => void;
};

function OrgSearchResults({ text, immediate, onRetry, onSelect }: ResultsProps) {
  const [results, setResults] = useState<OrganizationVo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const data = await searchOrganizations({
          pageNum: 1,
          pageSize: 15,
          conditions: {
            fuzzyConditions: { text },
            exactConditions: {},
          },
        });
        if (!cancelled) setResults(data.result);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "搜索组织失败");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    if (immediate) {
      void load();
      return () => {
        cancelled = true;
      };
    }
    const timer = setTimeout(() => {
      void load();
    }, 250);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [text, immediate]);

  return (
    <div
      style={{
        marginTop: 8,
        maxHeight: 240,
        overflowY: "auto",
        border: "1px solid var(--ant-color-border-secondary)",
      }}
    >
      {loading ? (
        <div style={{ padding: 12, textAlign: "center" }}>
          <Spin size="small" />
        </div>
      ) : error ? (
        <Alert type="error" showIcon title={error} action={<Button onClick={onRetry}>重试</Button>} />
      ) : results.length === 0 ? (
        <Empty style={{ padding: 12 }} image={Empty.PRESENTED_IMAGE_SIMPLE} description="无匹配结果" />
      ) : (
        <List<OrganizationVo>
          size="small"
          dataSource={results}
          renderItem={(r) => (
            <List.Item style={{ cursor: "pointer", padding: "6px 12px" }} onClick={() => onSelect(r.orgCode)}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  width: "100%",
                  alignItems: "center",
                }}
              >
                <span>
                  {r.orgName}
                  <span className={styles["org-code"]}>({r.orgCode})</span>
                </span>
                <StatusTag domain="org" status={r.status} />
              </div>
            </List.Item>
          )}
        />
      )}
    </div>
  );
}
