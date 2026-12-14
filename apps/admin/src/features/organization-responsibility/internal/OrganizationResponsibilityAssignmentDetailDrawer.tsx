import styles from "@admin/components/detail/DetailDrawer.module.less";
import DetailHeaderActions from "@admin/components/detail/DetailHeaderActions";
import {
  formatOrganizationPath,
  formatOrganizationResponsibilityStatus,
  formatOrganizationResponsibilityType,
  formatReference,
  organizationResponsibilityStatusColors,
} from "@admin/domain/organization-responsibility";
import AuditLogTable from "@admin/features/audit/AuditLogTable";
import type { OrganizationResponsibilityAssignmentView } from "@admin/services/organization-responsibility";
import { Alert, Button, Descriptions, type DescriptionsProps, Drawer, Space, Tabs, Tag, Typography, theme } from "antd";
import OrganizationResponsibilityAssignmentLifecycleActions from "./OrganizationResponsibilityAssignmentLifecycleActions";
import type { useOrganizationResponsibilityAssignments } from "./useOrganizationResponsibilityAssignments";

type Props = ReturnType<typeof useOrganizationResponsibilityAssignments>["drawer"] & {
  canAccessAudit: boolean;
  focusTriggerAfterClose: boolean;
};

function formatTime(value: string | Date) {
  return new Date(value instanceof Date ? value.getTime() : value).toLocaleString();
}

function assignmentDetailItems(detail: OrganizationResponsibilityAssignmentView): DescriptionsProps["items"] {
  return [
    {
      key: "type",
      label: "责任类型",
      style: { width: "50%" },
      children: formatOrganizationResponsibilityType(detail.type, { includeCode: false }),
    },
    {
      key: "target",
      label: "目标组织",
      style: { width: "50%" },
      children: formatReference(
        `${detail.targetOrganization.orgName}（${detail.targetOrganization.orgCode}）`,
        detail.targetOrganization.isDelete,
      ),
    },
    {
      key: "target-path",
      label: "目标组织路径",
      span: "filled",
      children: formatOrganizationPath(detail.targetOrganization.fullPath),
    },
    {
      key: "start-time",
      label: "生效时间",
      children: formatTime(detail.startTime),
    },
    {
      key: "end-time",
      label: "结束时间",
      children: detail.endTime === null ? "—" : formatTime(detail.endTime),
    },
  ];
}

function holderItems(detail: OrganizationResponsibilityAssignmentView): DescriptionsProps["items"] {
  return [
    {
      key: "user",
      label: "持有人",
      style: { width: "50%" },
      children: formatReference(
        `${detail.holder.user.name}（${detail.holder.user.username}）`,
        detail.holder.user.isDelete,
      ),
    },
    {
      key: "position",
      label: "岗位",
      style: { width: "50%" },
      children: formatReference(
        `${detail.holder.position.posName}（${detail.holder.position.posCode}）`,
        detail.holder.position.isDelete,
      ),
    },
    {
      key: "org-path",
      label: "任职组织路径",
      span: "filled",
      children: formatOrganizationPath(detail.holder.organization.fullPath),
    },
  ];
}

export default function OrganizationResponsibilityAssignmentDetailDrawer({
  canAccessAudit,
  focusTriggerAfterClose,
  activeDetailId,
  detail,
  detailLoading,
  detailError,
  lifecycleLoading,
  auditRevision,
  closeDetail,
  retryDetail,
  runLifecycleCommand,
}: Props) {
  const { token } = theme.useToken();
  return (
    <Drawer
      title={
        detail ? (
          <Space size={6} wrap>
            <span>{formatReference(detail.targetOrganization.orgName, detail.targetOrganization.isDelete)}</span>
            <Typography.Text type="secondary" style={{ fontSize: 13 }}>
              {formatOrganizationResponsibilityType(detail.type, { includeCode: false })}
            </Typography.Text>
            <Tag color={organizationResponsibilityStatusColors[detail.status] ?? "default"}>
              {formatOrganizationResponsibilityStatus(detail.status)}
            </Tag>
          </Space>
        ) : (
          "责任任命详情"
        )
      }
      open={activeDetailId !== null}
      loading={detailLoading && !detail}
      size={840}
      onClose={closeDetail}
      focusable={{ focusTriggerAfterClose }}
      classNames={{ header: styles["drawer-header"], extra: styles["drawer-actions"] }}
      styles={{ header: { padding: "14px 20px" }, body: { padding: "16px 20px", background: token.colorBgLayout } }}
      extra={
        detail &&
        !detailError && (
          <DetailHeaderActions>
            <OrganizationResponsibilityAssignmentLifecycleActions
              loading={lifecycleLoading || detailLoading}
              assignment={detail}
              onCommand={runLifecycleCommand}
            />
          </DetailHeaderActions>
        )
      }
    >
      {detailError && activeDetailId !== null && (
        <Alert type="error" showIcon title={detailError} action={<Button onClick={retryDetail}>重试</Button>} />
      )}
      {detail && (
        <Tabs
          items={[
            {
              key: "detail",
              label: "任命详情",
              children: (
                <div className={styles.content}>
                  {[
                    { title: "任命信息", items: assignmentDetailItems(detail) },
                    { title: "持有人与任职", items: holderItems(detail) },
                  ].map((section) => (
                    <section
                      key={section.title}
                      aria-label={section.title}
                      className={`${styles.section} ${styles["basic-section"]}`}
                      style={{ background: token.colorBgContainer, borderColor: token.colorBorderSecondary }}
                    >
                      <div className={styles["section-header"]}>
                        <Typography.Title level={5} className={styles["section-title"]}>
                          {section.title}
                        </Typography.Title>
                      </div>
                      <Descriptions
                        className={styles.descriptions}
                        size="middle"
                        column={{ xs: 1, sm: 2 }}
                        styles={{
                          label: { fontSize: 13 },
                          content: { fontSize: 14, lineHeight: "24px", overflowWrap: "anywhere" },
                        }}
                        items={section.items}
                      />
                    </section>
                  ))}
                </div>
              ),
            },
            ...(canAccessAudit
              ? [
                  {
                    key: "audit",
                    label: "操作日志",
                    forceRender: true,
                    children: (
                      <section
                        aria-label="操作日志"
                        className={styles.section}
                        style={{ background: token.colorBgContainer, borderColor: token.colorBorderSecondary }}
                      >
                        <AuditLogTable
                          key={`${detail.id}:${auditRevision}`}
                          fixedConditions={{
                            targetType: "organization_responsibility_assignment",
                            targetId: detail.id,
                          }}
                          pageSize={10}
                          search={false}
                          size="small"
                        />
                      </section>
                    ),
                  },
                ]
              : []),
          ]}
        />
      )}
    </Drawer>
  );
}
