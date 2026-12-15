import {
  authMethodDisplay,
  browserDisplay,
  deviceTypeDisplay,
  formatRevokeSummary,
  formatSessionUser,
  operatingSystemDisplay,
  SessionManagementError,
  SessionManagementErrorKind,
  userRevokeSafetyGuidance,
} from "@admin/domain/session-management";
import { usePaginatedTableQuery } from "@admin/hooks/usePaginatedTableQuery";
import { useRequestSequence } from "@admin/hooks/useRequestSequence";
import {
  listSessions,
  revokeSessions,
  type SessionListItem,
  type SessionRevokeTarget,
} from "@admin/services/session-management";
import { type ActionType, type ProColumns, ProFormSelect, ProTable } from "@ant-design/pro-components";
import { Alert, Button, Modal, message, Space, Tag, Typography } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import { requestUserOptions } from "../session-selectors";
import ClientSessionsTable from "./ClientSessionsTable";
import RevokeButton from "./RevokeButton";
import UserSummary from "./UserSummary";

function renderOrigin(session: SessionListItem) {
  if (!session.origin) return "未知";
  const { origin } = session;
  return (
    <Space orientation="vertical" size={2}>
      <Typography.Text>{origin.ip ?? "未知 IP"}</Typography.Text>
      <Typography.Text type="secondary">
        {deviceTypeDisplay[origin.deviceType]} / {operatingSystemDisplay[origin.operatingSystem]} /{" "}
        {browserDisplay[origin.browser]}
      </Typography.Text>
    </Space>
  );
}

export default function SessionRecordsTab() {
  const actionRef = useRef<ActionType>(undefined);
  const clientActionRef = useRef<ActionType>(undefined);
  const table = usePaginatedTableQuery<{ userId?: number }>({
    actionRef,
    mapError: (error) =>
      error instanceof SessionManagementError && error.kind === SessionManagementErrorKind.LoginStateUnavailable
        ? "登录状态服务暂时不可用"
        : "会话记录加载失败",
  });
  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null);
  const [sessionRows, setSessionRows] = useState<SessionListItem[]>([]);
  const [revokingTarget, setRevokingTarget] = useState<SessionRevokeTarget | null>(null);
  const [canRevoke, setCanRevoke] = useState(false);
  const capabilityRequests = useRequestSequence();
  const beginCapabilityRead = useCallback(() => {
    const request = capabilityRequests.start();
    return (allowed: boolean) => {
      if (request.isCurrent()) setCanRevoke(allowed);
    };
  }, [capabilityRequests]);
  const refreshTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    },
    [],
  );

  const refreshSessions = () => {
    table.reload();
    clientActionRef.current?.reload();
  };

  const scheduleRefreshSessions = () => {
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
    }
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      refreshSessions();
    }, 0);
  };

  const executeRevoke = async (target: SessionRevokeTarget) => {
    setRevokingTarget(target);
    try {
      const { changed, result } = await revokeSessions(target);
      scheduleRefreshSessions();
      message[changed ? "success" : "info"](formatRevokeSummary(result.sessions));
    } catch (error) {
      const kind = error instanceof SessionManagementError ? error.kind : undefined;
      if (kind === SessionManagementErrorKind.CurrentSessionProtected) {
        message.error("当前管理会话受保护，未执行下线");
      } else if (kind === SessionManagementErrorKind.LoginStateUnavailable) {
        message.error("登录状态服务暂时不可用");
      } else if (kind === SessionManagementErrorKind.RequestFailed) {
        message.warning("会话下线结果未确认，请核对最新会话状态后再决定是否重新操作");
        beginCapabilityRead()(false);
        scheduleRefreshSessions();
      } else {
        message.error("会话下线失败");
      }
    } finally {
      setRevokingTarget(null);
    }
  };

  const confirmRevokeSession = (session: SessionListItem) => {
    const { record, principalSessionId } = session;
    const effect =
      record.kind === "clientSession"
        ? `仅终止应用 ${record.clientId} 的本次会话，保留用户登录和其他应用会话。`
        : "将终止本次用户登录及其所有应用会话。";
    Modal.confirm({
      title: "确认强制下线本次会话？",
      content: `目标用户：${formatSessionUser(session.user)}。${effect}${userRevokeSafetyGuidance}`,
      okText: "确认下线",
      okType: "danger",
      cancelText: "取消",
      onOk: () =>
        executeRevoke(
          record.kind === "clientSession"
            ? { type: "clientSession", clientSessionId: record.clientSessionId }
            : { type: "session", principalSessionId },
        ),
    });
  };

  const confirmRevokeUser = (session: SessionListItem) => {
    if (session.user.id === null) return;
    const userId = session.user.id;
    const effect = session.isCurrentUser
      ? "保留当前管理会话，终止本人的其他用户会话和全部应用会话。"
      : "将终止该用户的全部用户会话和应用会话。";
    Modal.confirm({
      title: "确认下线该用户全部会话？",
      content: `目标用户：${formatSessionUser(session.user)}。${effect}${userRevokeSafetyGuidance}`,
      okText: "确认下线",
      okType: "danger",
      cancelText: "取消",
      onOk: () => executeRevoke({ type: "user", userId }),
    });
  };

  const columns: ProColumns<SessionListItem>[] = [
    {
      title: "用户",
      key: "user",
      width: 160,
      render: (_, session) => (
        <UserSummary
          accountStatus={session.user.accountStatus}
          name={session.user.name}
          username={session.user.username}
        />
      ),
    },
    {
      title: "登录方式",
      dataIndex: "authMethods",
      width: 110,
      render: (_, session) => session.authMethods.map((method) => authMethodDisplay[method]).join("、"),
    },
    {
      title: "登录时间",
      dataIndex: "authTime",
      width: 180,
      render: (_, session) => new Date(session.authTime).toLocaleString(),
    },
    {
      title: "过期时间",
      dataIndex: "expiresAt",
      width: 180,
      render: (_, session) => new Date(session.expiresAt).toLocaleString(),
    },
    {
      title: "登录来源",
      key: "origin",
      width: 220,
      render: (_, session) => renderOrigin(session),
    },
    {
      title: "标记",
      key: "flags",
      width: 150,
      render: (_, session) => (
        <Space wrap>
          {session.isCurrentSession ? <Tag>当前会话</Tag> : null}
          {session.isCurrentUser ? <Tag>本人</Tag> : null}
        </Space>
      ),
    },
    {
      title: "操作",
      fixed: "right",
      key: "actions",
      width: 160,
      render: (_, session) => (
        <Space orientation="vertical" align="start" size={0}>
          <Button
            type="link"
            size="small"
            style={{ paddingInline: 0, fontWeight: 500 }}
            onClick={() =>
              setExpandedSessionId((current) =>
                current === session.principalSessionId ? null : session.principalSessionId,
              )
            }
          >
            {expandedSessionId === session.principalSessionId ? "收起应用会话" : "应用会话"}
          </Button>
          <RevokeButton
            protectedSession={session.isCurrentSession}
            canRevoke={canRevoke}
            isRevoking={revokingTarget !== null}
            loading={
              revokingTarget?.type === "session" && revokingTarget.principalSessionId === session.principalSessionId
            }
            onClick={() => confirmRevokeSession(session)}
          >
            强制下线本次
          </RevokeButton>
          <RevokeButton
            targetIssue={session.user.id === null ? "缺少用户标识" : undefined}
            canRevoke={canRevoke}
            isRevoking={revokingTarget !== null}
            loading={revokingTarget?.type === "user" && revokingTarget.userId === session.user.id}
            onClick={() => confirmRevokeUser(session)}
          >
            下线该用户全部
          </RevokeButton>
        </Space>
      ),
    },
  ];

  return (
    <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
      {table.loadError ? (
        <Alert showIcon type="error" message={table.loadError} description="请稍后手动刷新。" />
      ) : null}
      <ProTable<SessionListItem, typeof table.params>
        className="iam-admin-list"
        defaultSize="small"
        actionRef={actionRef}
        params={table.params}
        headerTitle={
          <div className="iam-admin-filters">
            <ProFormSelect
              ignoreFormItem
              request={requestUserOptions}
              debounceTime={300}
              placeholder="输入工号或姓名搜索"
              fieldProps={{
                "aria-label": "筛选会话用户",
                className: "iam-admin-search",
                style: { width: 280 },
                allowClear: true,
                showSearch: true,
                filterOption: false,
                value: table.filters.userId,
                onChange: (userId) => {
                  if (userId === table.filters.userId) return;
                  table.applyFilters({ userId });
                },
              }}
            />
          </div>
        }
        rowKey="principalSessionId"
        columns={columns}
        expandable={{
          expandedRowKeys: expandedSessionId ? [expandedSessionId] : [],
          showExpandColumn: false,
          expandedRowRender: (session, _index, _indent, expanded) =>
            expanded ? (
              <ClientSessionsTable
                key={session.principalSessionId}
                userSessionId={session.principalSessionId}
                actionRef={clientActionRef}
                revokingTarget={revokingTarget}
                canRevoke={canRevoke}
                onRevoke={confirmRevokeSession}
                beginCapabilityRead={beginCapabilityRead}
              />
            ) : null,
        }}
        dataSource={sessionRows}
        search={false}
        scroll={{ x: 1160 }}
        options={{ reload: false }}
        locale={table.loadError ? { emptyText: "加载失败" } : undefined}
        pagination={{
          defaultPageSize: 20,
          pageSizeOptions: [20, 50, 100],
          showSizeChanger: true,
        }}
        request={({ current, pageSize, filters: { userId } }) => {
          const updateCapability = beginCapabilityRead();
          return table.runRequest(
            { current, pageSize },
            (page) =>
              listSessions({
                ...page,
                conditions: {
                  userId: typeof userId === "number" ? userId : undefined,
                  kind: "userSession",
                },
              }),
            {
              onSuccess: (response) => {
                updateCapability(response.allowedActions?.revoke === true);
                setSessionRows(response.result);
              },
              onError: () => {
                updateCapability(false);
                setSessionRows([]);
              },
            },
          );
        }}
        toolBarRender={() => [
          <Button key="refresh" onClick={table.reload}>
            手动刷新
          </Button>,
        ]}
      />
    </Space>
  );
}
