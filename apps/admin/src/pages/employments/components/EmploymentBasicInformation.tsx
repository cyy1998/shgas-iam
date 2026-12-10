import AuthorizationActionButton from "@admin/components/AuthorizationActionButton";
import styles from "@admin/components/detail/DetailDrawer.module.less";
import { formatEmploymentOrgPath } from "@admin/features/employment/employment-select-options";
import type { EmploymentDetailVo, EmploymentUpdateParams } from "@admin/services/employment";
import { Descriptions, Space, Tag, Typography, theme } from "antd";
import EmploymentEditForm from "./EmploymentEditForm";

type Props = {
  detail: EmploymentDetailVo;
  editing: boolean;
  saving: boolean;
  canEditPeriod: boolean;
  canEditDescription: boolean;
  onEdit: () => void;
  onCancel: () => void;
  onSave: (patch: EmploymentUpdateParams) => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
};

function formatCompany(detail: EmploymentDetailVo) {
  const companyNodes = detail.organization.companyNodes;
  const company = companyNodes[companyNodes.length - 1];
  return company ? `${company.orgName} (${company.orgCode})` : "—";
}

function formatUser(detail: EmploymentDetailVo) {
  return `${detail.user.name} (${detail.user.username})`;
}

function formatPosition(detail: EmploymentDetailVo) {
  return `${detail.position.posName} (${detail.position.posCode})`;
}

export default function EmploymentBasicInformation({
  detail,
  editing,
  saving,
  canEditPeriod,
  canEditDescription,
  onEdit,
  onCancel,
  onSave,
  onDirtyChange,
}: Props) {
  const { token } = theme.useToken();

  return (
    <section
      aria-label="基本信息"
      className={`${styles.section} ${styles["basic-section"]}`}
      style={{ background: token.colorBgContainer, borderColor: token.colorBorderSecondary }}
    >
      <div className={styles["section-header"]}>
        <Typography.Title level={5} className={styles["section-title"]}>
          基本信息
        </Typography.Title>
        {!editing && !saving && (
          <AuthorizationActionButton
            decision={canEditPeriod ? detail.allowedActions.editPeriod : detail.allowedActions.editDescription}
            onClick={onEdit}
            type="link"
            size="small"
          >
            编辑
          </AuthorizationActionButton>
        )}
      </div>
      <Descriptions
        className={styles.descriptions}
        size="small"
        column={{ xs: 1, sm: 2 }}
        styles={{
          label: { fontSize: 13 },
          content: { fontSize: 14, lineHeight: "24px", overflowWrap: "anywhere" },
        }}
        items={[
          { key: "user", label: "用户", style: { width: "50%" }, children: formatUser(detail) },
          { key: "company", label: "公司", style: { width: "50%" }, children: formatCompany(detail) },
          {
            key: "organization",
            label: "组织路径",
            span: "filled",
            children: formatEmploymentOrgPath(detail.organization, ""),
          },
          { key: "position", label: "岗位", children: formatPosition(detail) },
          { key: "primary", label: "主岗", children: detail.isPrimary ? "是" : "否" },
          ...(!editing || !canEditPeriod
            ? [
                { key: "start", label: "开始日", children: detail.startTime ?? "—" },
                { key: "end", label: "截止日", children: detail.endTime ?? "—" },
              ]
            : []),
          ...(!editing || !canEditDescription
            ? [
                {
                  key: "description",
                  label: "备注",
                  span: "filled" as const,
                  children: <span className={styles.description}>{detail.description || "—"}</span>,
                },
              ]
            : []),
        ]}
      />
      {editing && (
        <EmploymentEditForm
          employment={detail}
          canEditPeriod={canEditPeriod}
          canEditDescription={canEditDescription}
          saving={saving}
          onSave={onSave}
          onCancel={onCancel}
          onDirtyChange={onDirtyChange}
        />
      )}
      <div className={styles["role-row"]}>
        <Typography.Text type="secondary" className={styles["field-label"]}>
          角色（{detail.roles.length}）
        </Typography.Text>
        <div className={styles["role-list"]}>
          {detail.roles.length === 0 ? (
            <Typography.Text type="secondary">—</Typography.Text>
          ) : (
            detail.roles.map((role) => (
              <Tag key={role} className={styles["role-tag"]}>
                {detail.roleNames[role] || "未命名角色"}
              </Tag>
            ))
          )}
        </div>
      </div>
      <Space className={styles.metadata} size={[20, 4]} wrap style={{ borderColor: token.colorBorderSecondary }}>
        <Typography.Text type="secondary">创建于 {new Date(detail.createTime).toLocaleString()}</Typography.Text>
        <Typography.Text type="secondary">更新于 {new Date(detail.updateTime).toLocaleString()}</Typography.Text>
      </Space>
    </section>
  );
}
