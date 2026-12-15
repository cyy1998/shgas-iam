import { SessionManagementError, SessionManagementErrorKind } from "@admin/domain/session-management";
import { usePaginatedTableQuery } from "@admin/hooks/usePaginatedTableQuery";
import { listSessions, type SessionListItem, type SessionRevokeTarget } from "@admin/services/session-management";
import { type ActionType, ProTable } from "@ant-design/pro-components";
import { Alert, Button, Space } from "antd";
import { type RefObject, useState } from "react";
import RevokeButton from "./RevokeButton";

type ClientSessionsTableProps = {
  userSessionId: string;
  actionRef: RefObject<ActionType | undefined>;
  revokingTarget: SessionRevokeTarget | null;
  canRevoke: boolean;
  onRevoke: (session: SessionListItem) => void;
  beginCapabilityRead: () => (allowed: boolean) => void;
};

export default function ClientSessionsTable(props: ClientSessionsTableProps) {
  const [rows, setRows] = useState<SessionListItem[]>([]);
  const [canRevoke, setCanRevoke] = useState(false);
  const { loadError, reload, runRequest } = usePaginatedTableQuery({
    actionRef: props.actionRef,
    mapError: (cause) =>
      cause instanceof SessionManagementError && cause.kind === SessionManagementErrorKind.LoginStateUnavailable
        ? "登录状态服务暂时不可用"
        : "应用会话加载失败",
  });

  return (
    <Space orientation="vertical" style={{ width: "100%" }}>
      {loadError ? <Alert showIcon type="error" title={loadError} /> : null}
      <ProTable<SessionListItem>
        size="small"
        actionRef={props.actionRef}
        rowKey={({ record, principalSessionId }) =>
          record.kind === "clientSession" ? record.clientSessionId : principalSessionId
        }
        headerTitle="应用会话"
        search={false}
        options={false}
        dataSource={rows}
        scroll={{ x: 720 }}
        pagination={{ defaultPageSize: 20, pageSizeOptions: [20, 50, 100] }}
        locale={{ emptyText: loadError ? "加载失败" : "暂无应用会话" }}
        columns={[
          {
            title: "应用",
            key: "client",
            dataIndex: ["record", "clientId"],
          },
          {
            title: "协议",
            key: "protocol",
            width: 120,
            render: (_, { record }) =>
              record.kind === "clientSession" && (record.protocol === "oidc" ? "OIDC" : "Custom SSO"),
          },
          {
            title: "授权时间",
            dataIndex: "authTime",
            width: 180,
            render: (_, row) => new Date(row.authTime).toLocaleString(),
          },
          {
            title: "过期时间",
            dataIndex: "expiresAt",
            width: 180,
            render: (_, row) => new Date(row.expiresAt).toLocaleString(),
          },
          {
            title: "操作",
            key: "actions",
            fixed: "right",
            width: 140,
            render: (_, row) =>
              row.record.kind === "clientSession" && (
                <RevokeButton
                  canRevoke={canRevoke && props.canRevoke}
                  isRevoking={props.revokingTarget !== null}
                  loading={
                    props.revokingTarget?.type === "clientSession" &&
                    props.revokingTarget.clientSessionId === row.record.clientSessionId
                  }
                  onClick={() => props.onRevoke(row)}
                >
                  下线应用会话
                </RevokeButton>
              ),
          },
        ]}
        request={(params) => {
          const updateCapability = props.beginCapabilityRead();
          return runRequest(
            params,
            (page) =>
              listSessions({
                ...page,
                conditions: {
                  kind: "clientSession",
                  userSessionId: props.userSessionId,
                },
              }),
            {
              onSuccess: (response) => {
                setRows(response.result);
                const allowed = response.allowedActions?.revoke === true;
                setCanRevoke(allowed);
                updateCapability(allowed);
              },
              onError: () => {
                setRows([]);
                setCanRevoke(false);
                updateCapability(false);
              },
            },
          );
        }}
        toolBarRender={() => [
          <Button key="refresh" onClick={reload}>
            刷新应用会话
          </Button>,
        ]}
      />
    </Space>
  );
}
