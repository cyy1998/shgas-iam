import type { AuditLogSearchConditions, AuditLogVo } from "@admin/services/audit";
import { searchAuditLogs } from "@admin/services/audit";
import { resetTableToFirstPage } from "@admin/utils/table-pagination";
import type { ActionType, ProColumns } from "@ant-design/pro-components";
import { ProTable } from "@ant-design/pro-components";
import { Alert, Button, Space, Tag, Typography } from "antd";
import { useLayoutEffect, useRef, useState } from "react";
import AuditLogDetailDrawer from "./internal/AuditLogDetailDrawer";
import AuditLogFilters, { type AuditLogFilterValues } from "./internal/AuditLogFilters";
import { getActionLabel, getActorDisplay, getTargetDisplay, outcomeLabels } from "./internal/auditLogDisplay";
import { buildConditions } from "./internal/auditLogTable.helpers";

type AuditLogTableRow = AuditLogVo & {
  actorKeyword?: string;
  actions?: string[];
  eventTimeRange?: [string, string];
  targetKeyword?: string;
};

const outcomeValueEnum: Record<string, { status: string; text: string }> = {
  success: { text: outcomeLabels.success, status: "Success" },
  failure: { text: outcomeLabels.failure, status: "Error" },
};

function formatDate(value: AuditLogVo["eventTime"]) {
  return value ? new Date(value).toLocaleString() : "—";
}

function renderActor(row: AuditLogVo) {
  const actor = getActorDisplay(row);
  return (
    <Space size={6} wrap>
      <Tag>{actor.typeLabel}</Tag>
      <Space orientation="vertical" size={0}>
        <Typography.Text style={{ wordBreak: "break-all" }}>{actor.name ?? actor.code}</Typography.Text>
        {actor.name && actor.code !== actor.name ? (
          <Typography.Text type="secondary" style={{ wordBreak: "break-all" }}>
            {actor.code}
          </Typography.Text>
        ) : null}
      </Space>
    </Space>
  );
}

function renderTarget(row: AuditLogVo) {
  const target = getTargetDisplay(row);
  return (
    <Space size={6} wrap>
      <Tag>{target.typeLabel}</Tag>
      <Space orientation="vertical" size={0}>
        <Typography.Text style={{ wordBreak: "break-all" }}>{target.name ?? target.code}</Typography.Text>
        {target.name && target.code !== target.name ? (
          <Typography.Text type="secondary" style={{ wordBreak: "break-all" }}>
            {target.code}
          </Typography.Text>
        ) : null}
      </Space>
    </Space>
  );
}

type Props = {
  fixedConditions?: Partial<AuditLogSearchConditions>;
  pageSize?: number;
  search?: boolean;
  size?: "small" | "middle" | "large";
};

export default function AuditLogTable({ fixedConditions = {}, pageSize = 20, search = true, size = "small" }: Props) {
  const fixedConditionsKey = JSON.stringify(Object.entries(fixedConditions).sort(([a], [b]) => a.localeCompare(b)));
  const actionRef = useRef<ActionType>(null);
  const requestSequence = useRef(0);
  const [filters, setFilters] = useState<AuditLogFilterValues>({});
  const filtersKey = JSON.stringify(filters);
  const previousQuery = useRef({ fixedConditionsKey, filtersKey });
  const [selectedLog, setSelectedLog] = useState<AuditLogVo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useLayoutEffect(() => {
    const previous = previousQuery.current;
    if (previous.fixedConditionsKey !== fixedConditionsKey || previous.filtersKey !== filtersKey) {
      resetTableToFirstPage(actionRef);
      if (previous.fixedConditionsKey !== fixedConditionsKey) setSelectedLog(null);
      previousQuery.current = { fixedConditionsKey, filtersKey };
    }
    return () => {
      requestSequence.current += 1;
    };
  }, [fixedConditionsKey, filtersKey]);

  const columns: ProColumns<AuditLogTableRow>[] = [
    {
      title: "动作",
      dataIndex: "action",
      width: 240,
      search: false,
      render: (_, row) => (
        <Space orientation="vertical" size={0}>
          <Typography.Text>{getActionLabel(row.action)}</Typography.Text>
          <Typography.Text code type="secondary" style={{ whiteSpace: "normal" }}>
            {row.action}
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: "结果",
      dataIndex: "outcome",
      width: 90,
      valueType: "select",
      valueEnum: outcomeValueEnum,
      render: (_, row) => (
        <Tag color={row.outcome === "success" ? "green" : "red"}>
          {outcomeValueEnum[row.outcome]?.text ?? row.outcome}
        </Tag>
      ),
    },
    {
      title: "操作者",
      key: "actor",
      width: 180,
      search: false,
      render: (_, row) => renderActor(row),
    },
    {
      title: "目标对象",
      key: "target",
      width: 180,
      search: false,
      render: (_, row) => renderTarget(row),
    },
    {
      title: "来源",
      dataIndex: "sourceApp",
      width: 110,
      search: false,
    },
    {
      title: "IP",
      dataIndex: "ip",
      width: 140,
      search: false,
      render: (_, row) => row.ip ?? "—",
    },
    {
      title: "Request ID",
      dataIndex: "requestId",
      width: 180,
      render: (_, row) =>
        row.requestId ? (
          <Typography.Text code ellipsis copyable>
            {row.requestId}
          </Typography.Text>
        ) : (
          "—"
        ),
    },
    {
      title: "Trace ID",
      dataIndex: "traceId",
      width: 220,
      render: (_, row) =>
        row.traceId ? (
          <Typography.Text code ellipsis copyable>
            {row.traceId}
          </Typography.Text>
        ) : (
          "—"
        ),
    },
    {
      title: "时间",
      dataIndex: "eventTime",
      width: 170,
      search: false,
      render: (_, row) => formatDate(row.eventTime),
    },
    {
      title: "操作",
      fixed: "right",
      valueType: "option",
      width: 80,
      render: (_, row) => [
        <Button key="detail" type="link" size="small" style={{ paddingInline: 0 }} onClick={() => setSelectedLog(row)}>
          详情
        </Button>,
      ],
    },
  ];

  return (
    <>
      <ProTable<AuditLogTableRow>
        className="iam-admin-list"
        rowKey="id"
        size={search ? undefined : size}
        defaultSize={size}
        columns={columns}
        search={false}
        params={{ ...filters, fixedConditionsKey }}
        actionRef={actionRef}
        headerTitle={search ? <AuditLogFilters values={filters} onChange={setFilters} /> : false}
        options={search ? undefined : false}
        pagination={{ defaultPageSize: pageSize, showSizeChanger: search }}
        request={async (params) => {
          const sequence = ++requestSequence.current;
          try {
            const data = await searchAuditLogs({
              pageNum: params.current ?? 1,
              pageSize: params.pageSize ?? pageSize,
              conditions: buildConditions(params, fixedConditions),
            });
            if (sequence !== requestSequence.current) return { success: false };
            setLoadError(null);
            return {
              data: data.result,
              total: data.total,
              success: true,
            };
          } catch (err) {
            if (sequence !== requestSequence.current) return { success: false };
            setLoadError(err instanceof Error && err.message ? err.message : "加载日志失败");
            return { data: [], total: actionRef.current?.pageInfo?.total };
          }
        }}
        scroll={{ x: 1400 }}
        locale={{
          emptyText:
            loadError === null ? (
              "暂无审计日志"
            ) : (
              <Alert
                type="error"
                title={loadError}
                showIcon
                action={<Button onClick={() => void actionRef.current?.reload()}>重试</Button>}
              />
            ),
        }}
      />

      <AuditLogDetailDrawer open={selectedLog !== null} auditLog={selectedLog} onClose={() => setSelectedLog(null)} />
    </>
  );
}
