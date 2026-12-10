import { useAccess } from "@admin/app/access";
import AuthorizationActionButton from "@admin/components/AuthorizationActionButton";
import styles from "@admin/components/detail/DetailDrawer.module.less";
import StatusTag from "@admin/components/StatusTag";
import EmploymentFormModal from "@admin/features/employment/EmploymentFormModal";
import EmploymentLifecycleActions from "@admin/features/employment/EmploymentLifecycleActions";
import EmploymentPrimaryActions from "@admin/features/employment/EmploymentPrimaryActions";
import { formatEmploymentOrgPath } from "@admin/features/employment/employment-select-options";
import TransferModal from "@admin/features/employment/TransferModal";
import EmploymentResponsibilitySummary from "@admin/features/organization-responsibility/EmploymentResponsibilitySummary";
import type { UserDetailVo } from "@admin/services/user";
import { EmploymentStatus, UserStatus } from "@iam/contracts-core";
import { Button, Checkbox, ConfigProvider, Space, Table, Tag, Tooltip, Typography, theme } from "antd";
import type { ColumnsType } from "antd/es/table";
import { type CSSProperties, useState } from "react";
import { Link } from "react-router";
import userStyles from "./UserDetail.module.less";

type EmploymentRow = UserDetailVo["employments"][number];

const employmentTableActionStyle: CSSProperties = {
  fontWeight: "inherit",
  fontSize: 13,
  paddingInline: 0,
  height: 24,
};

const formatEmploymentPosition = (row: EmploymentRow) => `${row.position.posName} (${row.position.posCode})`;

type Props = {
  detail: Pick<UserDetailVo, "username" | "name" | "status" | "employments">;
  saving: boolean;
  onChanged: () => Promise<void> | void;
};

export default function UserEmploymentsSection({ detail, saving, onChanged }: Props) {
  const access = useAccess();
  const { token } = theme.useToken();
  const [employmentFormOpen, setEmploymentFormOpen] = useState(false);
  const [transferEmployment, setTransferEmployment] = useState<EmploymentRow | null>(null);
  const [showEndedEmployments, setShowEndedEmployments] = useState(false);
  const { employments } = detail;
  const visibleEmployments = employments.filter(
    (row) => showEndedEmployments || row.status !== EmploymentStatus.Disable,
  );

  const employmentColumns: ColumnsType<EmploymentRow> = [
    {
      title: "任职信息",
      key: "employment",
      fixed: "left",
      width: 200,
      render: (_: unknown, row) => (
        <Space orientation="vertical" size={4} style={{ width: "100%", minWidth: 0 }}>
          <Typography.Text strong style={{ fontSize: 13, overflowWrap: "anywhere" }}>
            {formatEmploymentOrgPath(row.organization)}
          </Typography.Text>
          <Space size={6} wrap>
            {access.canAccessEmployment && row.managementPath ? (
              <Link to={row.managementPath} style={{ fontSize: 12, overflowWrap: "anywhere" }}>
                {formatEmploymentPosition(row)}
              </Link>
            ) : (
              <Typography.Text type="secondary" style={{ fontSize: 12, overflowWrap: "anywhere" }}>
                {formatEmploymentPosition(row)}
              </Typography.Text>
            )}
            <StatusTag domain="employment" status={row.status} />
            {row.isPrimary ? <Tag style={{ marginInlineEnd: 0 }}>主岗</Tag> : null}
          </Space>
        </Space>
      ),
    },
    {
      title: "任职期间",
      key: "period",
      width: 120,
      render: (_: unknown, row) => (
        <div style={{ fontSize: 12, lineHeight: "24px" }}>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              开始{" "}
            </Typography.Text>
            {row.startTime ?? "—"}
          </div>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              结束{" "}
            </Typography.Text>
            {row.endTime ?? "—"}
          </div>
        </div>
      ),
    },
  ];

  if (access.canAccessOrganizationResponsibility) {
    employmentColumns.push({
      title: "组织责任",
      key: "responsibilities",
      width: 210,
      render: (_: unknown, row: EmploymentRow) => (
        <EmploymentResponsibilitySummary key={`${row.id}-${row.status}`} employmentId={row.id} compact />
      ),
    });
  }

  if (access.canAccessEmployment) {
    employmentColumns.push({
      title: "操作",
      key: "action",
      width: 150,
      render: (_: unknown, row: EmploymentRow) => {
        const hasAllowedAction = Object.values(row.allowedActions).some((decision) => decision.allowed);
        if (!row.managementPath && !hasAllowedAction) return null;
        return (
          <ConfigProvider componentSize="small">
            <Space size={[12, 0]} wrap>
              <AuthorizationActionButton
                decision={row.allowedActions.transfer}
                onClick={() => setTransferEmployment(row)}
                style={employmentTableActionStyle}
                type="link"
              >
                转岗
              </AuthorizationActionButton>
              <EmploymentPrimaryActions
                decision={row.isPrimary ? row.allowedActions.clearPrimary : row.allowedActions.setPrimary}
                buttonStyle={employmentTableActionStyle}
                buttonType="link"
                employment={row}
                onSuccess={onChanged}
              />
              <EmploymentLifecycleActions
                buttonStyle={employmentTableActionStyle}
                buttonType="link"
                decisions={row.allowedActions}
                employment={row}
                onSuccess={onChanged}
              />
            </Space>
          </ConfigProvider>
        );
      },
    });
  }

  return (
    <>
      {access.canAccessEmployment && (
        <>
          <EmploymentFormModal
            open={employmentFormOpen}
            presetUsername={detail.username}
            presetName={detail.name}
            presetUserStatus={detail.status}
            onOpenChange={setEmploymentFormOpen}
            onSuccess={async () => {
              setEmploymentFormOpen(false);
              await onChanged();
            }}
          />
          <TransferModal
            open={transferEmployment !== null}
            employment={transferEmployment}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setTransferEmployment(null);
            }}
            onSuccess={async () => {
              setTransferEmployment(null);
              await onChanged();
            }}
          />
        </>
      )}
      <section
        aria-label="雇佣信息"
        className={styles.section}
        inert={saving}
        style={{ background: token.colorBgContainer, borderColor: token.colorBorderSecondary }}
      >
        <div className={styles["section-header"]}>
          <Space size={8}>
            <Typography.Title level={5} className={styles["section-title"]}>
              雇佣信息
            </Typography.Title>
            <Tag style={{ marginInlineEnd: 0 }}>{employments.length}</Tag>
          </Space>
          <Space size={[12, 8]} wrap>
            <Checkbox
              checked={showEndedEmployments}
              onChange={(event) => setShowEndedEmployments(event.target.checked)}
              style={{ fontSize: 12 }}
            >
              显示已结束任职
            </Checkbox>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {visibleEmployments.length} / {employments.length} 条
            </Typography.Text>
            {access.canCreateEmployment && (
              <Tooltip
                title={
                  detail.status === UserStatus.Disable
                    ? "用户已停用，请由有权限的管理员恢复账号后再新增任职"
                    : undefined
                }
              >
                <span>
                  <Button
                    size="small"
                    type="primary"
                    disabled={detail.status === UserStatus.Disable}
                    onClick={() => setEmploymentFormOpen(true)}
                  >
                    + 新增雇佣
                  </Button>
                </span>
              </Tooltip>
            )}
          </Space>
        </div>
        <Typography.Paragraph className={userStyles["mobile-table-hint"]}>左右滑动查看任职详情</Typography.Paragraph>
        <ConfigProvider
          theme={{
            token: { fontSize: 13 },
            components: { Table: { headerBg: token.colorFillAlter, cellPaddingBlockSM: 10 } },
          }}
        >
          <Table<EmploymentRow>
            rowKey="id"
            size="small"
            tableLayout="fixed"
            columns={employmentColumns}
            dataSource={visibleEmployments}
            pagination={false}
            scroll={{
              x: 360 + (access.canAccessOrganizationResponsibility ? 210 : 0) + (access.canAccessEmployment ? 150 : 0),
            }}
            locale={{
              emptyText: showEndedEmployments || employments.length === 0 ? "暂无雇佣" : "暂无未结束任职",
            }}
          />
        </ConfigProvider>
      </section>
    </>
  );
}
