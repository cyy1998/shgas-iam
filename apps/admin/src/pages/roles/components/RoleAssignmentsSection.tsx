import styles from "@admin/components/detail/DetailDrawer.module.less";
import DetailHeaderActions from "@admin/components/detail/DetailHeaderActions";
import { useKeyedLock } from "@admin/hooks/useKeyedLock";
import { roleAssignmentTargetTypeOptions } from "@admin/pages/roles/role-selectors";
import {
  deleteRoleAssignment,
  type RoleAssignmentVo,
  searchRoleAssignments,
  updateRoleAssignmentScope,
} from "@admin/services/role";
import { resolveEmptyPageFallback } from "@admin/utils/table-pagination";
import { PlusOutlined } from "@ant-design/icons";
import { type ActionType, type ProColumns, ProTable } from "@ant-design/pro-components";
import { RoleAssignmentTargetType } from "@iam/contracts-core";
import { Button, ConfigProvider, Modal, message, Space, Tag, Typography, theme } from "antd";
import { useRef, useState } from "react";
import RoleAssignmentFormModal from "./RoleAssignmentFormModal";
import roleStyles from "./RoleDetailDrawer.module.less";

type AssignmentFilters = {
  targetText?: string;
  targetType?: RoleAssignmentTargetType;
  includeDescendants?: string | boolean;
};

type Props = {
  roleCode: string;
  assignmentCount: number;
  saving: boolean;
  onChanged: () => void;
  onError: (error: unknown) => void;
};

export default function RoleAssignmentsSection({ roleCode, assignmentCount, saving, onChanged, onError }: Props) {
  const { token } = theme.useToken();
  const assignmentActionRef = useRef<ActionType>(undefined);
  const assignmentScopeLock = useKeyedLock<number>();
  const [assignmentFormOpen, setAssignmentFormOpen] = useState(false);

  const reloadAssignments = () => {
    assignmentActionRef.current?.reload();
    onChanged();
  };

  const onDeleteAssignment = (row: RoleAssignmentVo) => {
    Modal.confirm({
      title: `删除 ${row.targetTypeText} 分配？`,
      content: `${row.target.name} 将不再通过该角色获得授权。`,
      okType: "danger",
      onOk: async () => {
        try {
          const outcome = await deleteRoleAssignment(roleCode, row.id);
          message.success(outcome.changed ? "分配已删除" : "无需修改");
          reloadAssignments();
        } catch (err) {
          onError(err);
        }
      },
    });
  };

  const onToggleScope = async (row: RoleAssignmentVo) => {
    const release = assignmentScopeLock.tryAcquire(row.id);
    if (!release) return;
    try {
      const outcome = await updateRoleAssignmentScope(roleCode, row.id, !row.includeDescendants);
      message.success(outcome.changed ? "作用范围已更新" : "无需修改");
      reloadAssignments();
    } catch (err) {
      onError(err);
    } finally {
      release();
    }
  };

  const assignmentColumns: ProColumns<RoleAssignmentVo>[] = [
    {
      title: "类型",
      dataIndex: "targetType",
      width: 72,
      valueType: "select",
      valueEnum: Object.fromEntries(roleAssignmentTargetTypeOptions.map((o) => [o.value, { text: o.label }])),
      fieldProps: { placeholder: "全部类型", allowClear: true },
      render: (_, row) => <Tag>{row.targetTypeText}</Tag>,
    },
    {
      title: "对象",
      dataIndex: "targetText",
      fieldProps: { placeholder: "搜索对象名称或编码", allowClear: true },
      render: (_, row) => (
        <div style={{ overflowWrap: "anywhere" }}>
          <Typography.Text style={{ fontSize: 13 }}>{row.target.name}</Typography.Text>
          {row.targetType !== RoleAssignmentTargetType.Employment && row.target.status !== null && (
            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {row.target.code}
              </Typography.Text>
            </div>
          )}
        </div>
      ),
    },
    {
      title: "作用范围",
      dataIndex: "includeDescendants",
      width: 112,
      valueType: "select",
      valueEnum: {
        true: { text: "含下级组织" },
        false: { text: "仅当前对象" },
      },
      fieldProps: { placeholder: "全部范围", allowClear: true },
      render: (_, row) => row.scopeText,
    },
    {
      title: "创建时间",
      dataIndex: "createTime",
      width: 100,
      search: false,
      render: (_, row) => (
        <Typography.Text type="secondary" style={{ fontSize: 12 }} title={new Date(row.createTime).toLocaleString()}>
          {new Date(row.createTime).toLocaleDateString()}
        </Typography.Text>
      ),
    },
    {
      title: "操作",
      valueType: "option",
      width: 140,
      render: (_, row) => (
        <Space size={[12, 0]} wrap>
          {row.targetType === RoleAssignmentTargetType.Organization ? (
            <Button
              key="scope"
              type="link"
              size="small"
              loading={assignmentScopeLock.isLocked(row.id)}
              disabled={assignmentScopeLock.isLocked(row.id)}
              style={{ paddingInline: 0, fontSize: 13, fontWeight: 400 }}
              onClick={() => onToggleScope(row)}
            >
              {row.includeDescendants ? "仅本组织" : "含下级"}
            </Button>
          ) : null}
          <Button
            key="delete"
            type="link"
            size="small"
            danger
            style={{ paddingInline: 0, fontSize: 13, fontWeight: 400 }}
            onClick={() => onDeleteAssignment(row)}
          >
            删除
          </Button>
        </Space>
      ),
    },
  ];

  return (
    <>
      <section
        aria-label="分配对象"
        className={styles.section}
        inert={saving}
        style={{ background: token.colorBgContainer, borderColor: token.colorBorderSecondary }}
      >
        <div className={styles["section-header"]}>
          <Space size={8}>
            <Typography.Title level={5} className={styles["section-title"]}>
              分配对象
            </Typography.Title>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              共 {assignmentCount} 个
            </Typography.Text>
          </Space>
          <DetailHeaderActions>
            <Button type="primary" icon={<PlusOutlined aria-hidden />} onClick={() => setAssignmentFormOpen(true)}>
              新增分配
            </Button>
          </DetailHeaderActions>
        </div>
        <ProTable<RoleAssignmentVo, AssignmentFilters>
          actionRef={assignmentActionRef}
          rowKey="id"
          size="small"
          columns={assignmentColumns}
          cardProps={false}
          search={{
            labelWidth: "auto",
            layout: "vertical",
            defaultCollapsed: false,
            collapseRender: false,
            span: 6,
            searchGutter: 0,
            style: { padding: 0 },
          }}
          searchFormRender={(_, form) => (
            <ConfigProvider
              theme={{
                components: { Form: { labelFontSize: 12, labelColor: token.colorTextSecondary } },
              }}
            >
              <div
                className={roleStyles.filters}
                style={{ background: token.colorFillAlter, borderColor: token.colorBorderSecondary }}
              >
                {form}
              </div>
            </ConfigProvider>
          )}
          form={{ size: "middle" }}
          scroll={{ x: 620 }}
          options={false}
          toolBarRender={false}
          pagination={{ defaultPageSize: 10, showSizeChanger: true }}
          request={async (params) => {
            try {
              const { current = 1, pageSize = 10, targetText, targetType, includeDescendants } = params;
              const includeValue =
                includeDescendants === undefined
                  ? undefined
                  : includeDescendants === true || includeDescendants === "true";
              const data = await searchRoleAssignments(roleCode, {
                pageNum: current,
                pageSize,
                conditions: {
                  fuzzyConditions: targetText ? { text: targetText } : {},
                  exactConditions: {
                    targetType,
                    includeDescendants: includeValue,
                  },
                },
              });
              const fallback = resolveEmptyPageFallback({
                current,
                pageSize,
                total: data.total,
                itemCount: data.result.length,
              });
              if (
                fallback !== null &&
                fallback < current &&
                assignmentActionRef.current?.pageInfo?.current === current
              ) {
                assignmentActionRef.current.setPageInfo?.({ current: fallback, total: data.total });
                return { data: [], total: data.total, success: false };
              }
              return {
                data: data.result,
                total: data.total,
                success: true,
              };
            } catch (err) {
              onError(err);
              return { data: [], total: 0, success: false };
            }
          }}
        />
      </section>
      <RoleAssignmentFormModal
        open={assignmentFormOpen}
        roleCode={roleCode}
        onOpenChange={setAssignmentFormOpen}
        onSuccess={reloadAssignments}
        onError={onError}
      />
    </>
  );
}
