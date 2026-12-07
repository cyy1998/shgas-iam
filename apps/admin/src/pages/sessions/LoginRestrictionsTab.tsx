import UserSummary from "@admin/pages/sessions/components/UserSummary";
import { formatSessionUser, requestUserOptions } from "@admin/pages/sessions/session-selectors";
import {
  LoginRestrictionListError,
  LoginRestrictionListErrorKind,
  type LoginRestrictionListErrorKindValue,
  type LoginRestrictionListItem,
  LoginRestrictionReleaseError,
  LoginRestrictionReleaseErrorKind,
  listLoginRestrictions,
  releaseLoginRestriction,
} from "@admin/services/session-management";
import { resetTableToFirstPage, resolveEmptyPageFallback } from "@admin/utils/table-pagination";
import { type ActionType, type ProColumns, ProFormSelect, ProTable } from "@ant-design/pro-components";
import { Alert, Button, Modal, message, Space } from "antd";
import { useEffect, useRef, useState } from "react";

const triggerMethodDisplay = {
  password: "密码",
  mobile: "手机验证码",
  unknown: "未知",
} as const;

function formatRemainingSeconds(remainingSeconds: number) {
  const safeRemaining = Math.max(0, remainingSeconds);
  const minutes = Math.floor(safeRemaining / 60);
  const seconds = safeRemaining % 60;
  return `剩余 ${minutes} 分 ${seconds} 秒`;
}

function RemainingTime(props: { initialSeconds: number }) {
  const { initialSeconds } = props;
  const [remainingSeconds, setRemainingSeconds] = useState(initialSeconds);

  useEffect(() => {
    if (initialSeconds <= 0) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      const elapsedSeconds = Math.floor((Date.now() - startedAt) / 1_000);
      const nextRemainingSeconds = Math.max(0, initialSeconds - elapsedSeconds);
      setRemainingSeconds(nextRemainingSeconds);
      if (nextRemainingSeconds === 0) window.clearInterval(timer);
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [initialSeconds]);

  return formatRemainingSeconds(remainingSeconds);
}

export default function LoginRestrictionsTab() {
  const actionRef = useRef<ActionType>(undefined);
  const requestSequenceRef = useRef(0);
  const releasingUserIdRef = useRef<number | null>(null);
  const [filterUserId, setFilterUserId] = useState<number>();
  const [loadError, setLoadError] = useState<LoginRestrictionListErrorKindValue | null>(null);
  const [restrictionRows, setRestrictionRows] = useState<LoginRestrictionListItem[]>([]);
  const [releasingUserId, setReleasingUserId] = useState<number | null>(null);

  useEffect(
    () => () => {
      requestSequenceRef.current += 1;
    },
    [],
  );

  const refreshRestrictions = () => {
    actionRef.current?.reload();
  };

  const executeRelease = async (userId: number) => {
    if (releasingUserIdRef.current !== null) return;
    releasingUserIdRef.current = userId;
    setReleasingUserId(userId);
    try {
      const result = await releaseLoginRestriction({ userId });
      window.setTimeout(refreshRestrictions, 0);
      if (result.changed) {
        message.success("临时登录限制已解除，当前失败历史已清理");
      } else {
        message.warning("限制已自然过期或已被处理");
      }
    } catch (error) {
      if (
        error instanceof LoginRestrictionReleaseError &&
        error.kind === LoginRestrictionReleaseErrorKind.LoginStateUnavailable
      ) {
        message.error("登录状态服务暂时不可用");
      } else {
        message.error("临时登录限制解除失败");
      }
    } finally {
      releasingUserIdRef.current = null;
      setReleasingUserId(null);
    }
  };

  const confirmRelease = (restriction: LoginRestrictionListItem) => {
    Modal.confirm({
      title: "确认解除临时登录限制？",
      content: `目标用户：${formatSessionUser(restriction.user)}。解除会同时清除临时登录限制和当前失败历史，不会创建白名单或宽限期；之后发生的新失败会立即重新计数。此操作不会撤销、创建、续期或恢复任何已有 Principal Session。`,
      okText: "确认解除",
      okType: "danger",
      cancelText: "取消",
      onOk: () => executeRelease(restriction.user.id),
    });
  };

  const columns: ProColumns<LoginRestrictionListItem>[] = [
    {
      title: "用户",
      key: "user",
      width: 160,
      search: false,
      render: (_, restriction) => (
        <UserSummary
          accountStatus={restriction.user.accountStatus}
          name={restriction.user.name}
          username={restriction.user.username}
        />
      ),
    },
    {
      title: "限制原因",
      dataIndex: "cause",
      width: 180,
      search: false,
      render: () => "登录失败次数过多",
    },
    {
      title: "最后触发方式",
      dataIndex: "triggerMethod",
      width: 150,
      search: false,
      render: (_, restriction) => triggerMethodDisplay[restriction.triggerMethod],
    },
    {
      title: "自动解除时间",
      dataIndex: "restrictedUntil",
      width: 180,
      search: false,
      render: (_, restriction) => new Date(restriction.restrictedUntil).toLocaleString(),
    },
    {
      title: "剩余时间",
      dataIndex: "remainingSeconds",
      width: 140,
      search: false,
      render: (_, restriction) => (
        <RemainingTime
          key={`${restriction.restrictedUntil}:${restriction.remainingSeconds}`}
          initialSeconds={restriction.remainingSeconds}
        />
      ),
    },
    {
      title: "操作",
      fixed: "right",
      key: "actions",
      width: 120,
      search: false,
      render: (_, restriction) => (
        <Button
          type="link"
          size="small"
          style={{ paddingInline: 0, fontWeight: 500 }}
          danger
          disabled={releasingUserId !== null}
          loading={releasingUserId === restriction.user.id}
          onClick={() => confirmRelease(restriction)}
        >
          解除限制
        </Button>
      ),
    },
  ];

  return (
    <Space orientation="vertical" size="middle" style={{ width: "100%" }}>
      <Alert showIcon type="info" message="临时登录限制只阻止新的认证，不影响任何已有有效会话。" />
      {loadError ? (
        <Alert
          showIcon
          type="error"
          message={
            loadError === LoginRestrictionListErrorKind.LoginStateUnavailable
              ? "登录状态服务暂时不可用"
              : "临时登录限制加载失败"
          }
          description="请稍后手动刷新。"
        />
      ) : null}
      <ProTable<LoginRestrictionListItem>
        className="iam-admin-list"
        defaultSize="small"
        actionRef={actionRef}
        params={{ userId: filterUserId }}
        headerTitle={
          <div className="iam-admin-filters">
            <ProFormSelect
              ignoreFormItem
              request={requestUserOptions}
              debounceTime={300}
              placeholder="输入工号或姓名搜索"
              fieldProps={{
                "aria-label": "筛选限制用户",
                className: "iam-admin-search",
                style: { width: 280 },
                allowClear: true,
                showSearch: true,
                filterOption: false,
                value: filterUserId,
                onChange: (userId) => {
                  if (userId === filterUserId) return;
                  requestSequenceRef.current += 1;
                  resetTableToFirstPage(actionRef);
                  setFilterUserId(userId);
                },
              }}
            />
          </div>
        }
        rowKey={(restriction) => restriction.user.id}
        columns={columns}
        dataSource={restrictionRows}
        search={false}
        scroll={{ x: 1050 }}
        options={{ reload: false }}
        locale={loadError ? { emptyText: "加载失败" } : undefined}
        pagination={{
          defaultPageSize: 20,
          pageSizeOptions: [20, 50, 100],
          showSizeChanger: true,
        }}
        request={async (params) => {
          const sequence = ++requestSequenceRef.current;
          const {
            current = 1,
            pageSize = 20,
            userId,
          } = params as {
            current?: number;
            pageSize?: number;
            userId?: number;
          };
          try {
            const response = await listLoginRestrictions({
              conditions: {
                userId: typeof userId === "number" ? userId : undefined,
              },
              pageNum: current,
              pageSize,
            });
            if (sequence !== requestSequenceRef.current) return { data: [], total: 0, success: false };
            setLoadError(null);
            setRestrictionRows(response.result);
            const fallback = resolveEmptyPageFallback({
              current,
              pageSize,
              total: response.total,
              itemCount: response.result.length,
            });
            if (fallback !== null && fallback < current) {
              actionRef.current?.setPageInfo?.({ current: fallback, total: response.total });
              return { data: [], total: response.total, success: false };
            }
            return {
              data: response.result,
              total: response.total,
              success: true,
            };
          } catch (error) {
            if (sequence !== requestSequenceRef.current) return { data: [], total: 0, success: false };
            setLoadError(
              error instanceof LoginRestrictionListError ? error.kind : LoginRestrictionListErrorKind.RequestFailed,
            );
            setRestrictionRows([]);
            return {
              data: [],
              total: 0,
              success: false,
            };
          }
        }}
        toolBarRender={() => [
          <Button key="refresh" onClick={() => actionRef.current?.reload()}>
            手动刷新
          </Button>,
        ]}
      />
    </Space>
  );
}
