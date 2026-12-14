import { formatDelegationIdentity, periodState } from "@admin/domain/delegation";
import type { DelegationVo } from "@admin/services/delegation";
import { ClientDelegationStatus } from "@iam/contracts-core";
import { Button, Modal, Space, Table, Tag } from "antd";

export function DelegationsTable({
  rows,
  observedAt,
  loading,
  saving,
  onEdit,
  onChangeStatus,
}: {
  rows: DelegationVo[];
  observedAt: number;
  loading: boolean;
  saving: boolean;
  onEdit: (row: DelegationVo) => void;
  onChangeStatus: (row: DelegationVo, status: ClientDelegationStatus) => Promise<void>;
}) {
  return (
    <Table<DelegationVo>
      size="small"
      rowKey="id"
      loading={loading}
      dataSource={rows}
      scroll={{ x: 1200 }}
      columns={[
        {
          title: "应用",
          render: (_, row) =>
            formatDelegationIdentity(row.client.clientName, row.client.clientCode, row.client.isDelete),
        },
        {
          title: "委托人",
          render: (_, row) =>
            formatDelegationIdentity(row.delegatorName, row.delegatorUsername, row.delegatorUser.isDelete),
        },
        {
          title: "受托人",
          render: (_, row) =>
            formatDelegationIdentity(row.delegateeName, row.delegateeUsername, row.delegateeUser.isDelete),
        },
        {
          title: "组织范围",
          render: (_, row) =>
            `${formatDelegationIdentity(row.organizationScope.orgName, row.organizationScope.orgCode, row.organizationScope.isDelete)}及下级`,
        },
        {
          title: "期间",
          render: (_, row) => (
            <>
              {new Date(row.startTime).toLocaleString()}
              <br />至 {new Date(row.endTime).toLocaleString()}
            </>
          ),
        },
        {
          title: "状态",
          render: (_, row) => (
            <Space>
              <Tag>
                {row.status === ClientDelegationStatus.Disable
                  ? "已结束"
                  : row.status === ClientDelegationStatus.Pause
                    ? "暂停"
                    : "启用"}
              </Tag>
              <Tag>
                {periodState(row, observedAt) === "scheduled"
                  ? "未开始"
                  : periodState(row, observedAt) === "expired"
                    ? "已到期"
                    : row.status === ClientDelegationStatus.Enable
                      ? "生效中"
                      : "期间内"}
              </Tag>
            </Space>
          ),
        },
        { title: "说明", dataIndex: "description" },
        {
          title: "操作",
          width: 190,
          fixed: "right",
          render: (_, row) => (
            <Space size={8}>
              {row.allowedActions.edit.allowed && (
                <Button type="link" size="small" disabled={saving} onClick={() => onEdit(row)}>
                  编辑
                </Button>
              )}
              {row.allowedActions.pause.allowed && (
                <Button
                  type="link"
                  size="small"
                  disabled={saving}
                  onClick={() => {
                    void onChangeStatus(row, ClientDelegationStatus.Pause);
                  }}
                >
                  暂停
                </Button>
              )}
              {row.allowedActions.resume.allowed && (
                <Button
                  type="link"
                  size="small"
                  disabled={saving}
                  onClick={() => {
                    void onChangeStatus(row, ClientDelegationStatus.Enable);
                  }}
                >
                  恢复
                </Button>
              )}
              {row.allowedActions.end.allowed && (
                <Button
                  type="link"
                  size="small"
                  danger
                  disabled={saving}
                  onClick={() =>
                    Modal.confirm({
                      title: "结束此委托？",
                      content: `将结束 ${row.delegatorName} → ${row.delegateeName} 在「${row.client.clientName}」的委托，结束后不可恢复。`,
                      okType: "danger",
                      okText: "确认结束",
                      cancelText: "取消",
                      onOk: () => onChangeStatus(row, ClientDelegationStatus.Disable),
                    })
                  }
                >
                  结束
                </Button>
              )}
            </Space>
          ),
        },
      ]}
    />
  );
}
