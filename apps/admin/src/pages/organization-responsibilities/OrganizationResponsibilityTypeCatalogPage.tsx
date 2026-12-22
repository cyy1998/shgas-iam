import { useOrganizationResponsibilityTypes } from "@admin/features/organization-responsibility/useOrganizationResponsibilityTypes";
import { useAccess } from "@admin/hooks/useAccess";
import { useSingleFlight } from "@admin/hooks/useSingleFlight";
import {
  createOrganizationResponsibilityType,
  type OrganizationResponsibilityTypeUpdateInput,
  type OrganizationResponsibilityTypeView,
  setOrganizationResponsibilityTypeEnabled,
  updateOrganizationResponsibilityType,
} from "@admin/services/organization-responsibility";
import {
  ModalForm,
  PageContainer,
  ProFormDigit,
  ProFormSelect,
  ProFormText,
  ProFormTextArea,
} from "@ant-design/pro-components";
import {
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityTypeCodeSchema,
  OrganizationResponsibilityTypeDescriptionSchema,
  OrganizationResponsibilityTypeNameSchema,
  OrganizationResponsibilityTypeSchema,
} from "@iam/contracts-core";
import { Alert, Button, Card, message, Popconfirm, Space, Table, type TableColumnsType, Tag, Typography } from "antd";
import { useState } from "react";

const cardinalityLabels = {
  [OrganizationResponsibilityAssignmentCardinality.Single]: "单人",
  [OrganizationResponsibilityAssignmentCardinality.Multiple]: "多人",
};

const columns: TableColumnsType<OrganizationResponsibilityTypeView> = [
  {
    title: "Code",
    key: "code",
    render: (_, { code }) => <Typography.Text code>{code}</Typography.Text>,
  },
  { title: "名称", dataIndex: "name" },
  { title: "说明", key: "description", render: (_, { description }) => description ?? "—" },
  {
    title: "任命基数",
    key: "cardinality",
    render: (_, { assignmentCardinality }) => cardinalityLabels[assignmentCardinality],
  },
  { title: "展示顺序", dataIndex: "displayOrder" },
  {
    title: "状态",
    key: "enabled",
    render: (_, { enabled }) => <Tag color={enabled ? "success" : "default"}>{enabled ? "启用" : "停用"}</Tag>,
  },
];

type FormValues = Omit<OrganizationResponsibilityTypeView, "enabled" | "description"> & {
  description?: string | null;
};

type TypeForm = { kind: "create" } | { kind: "edit"; type: OrganizationResponsibilityTypeView };

function editPatch(
  current: OrganizationResponsibilityTypeView,
  values: Omit<OrganizationResponsibilityTypeView, "enabled">,
) {
  const { name, description, assignmentCardinality, displayOrder } = values;
  return {
    ...(name !== current.name && { name }),
    ...(description !== current.description && { description }),
    ...(assignmentCardinality !== current.assignmentCardinality && { assignmentCardinality }),
    ...(displayOrder !== current.displayOrder && { displayOrder }),
  } satisfies OrganizationResponsibilityTypeUpdateInput["patch"];
}

export default function OrganizationResponsibilityTypeCatalogPage() {
  const { canManageOrganizationResponsibilityTypes } = useAccess();
  const { types, loading, error, reload } = useOrganizationResponsibilityTypes();
  const [form, setForm] = useState<TypeForm | null>(null);
  const { active: saving, tryAcquire } = useSingleFlight();
  const editing = form?.kind === "edit" ? form.type : null;

  async function save(mutation: () => Promise<{ changed: boolean }>, successMessage: string) {
    if (!canManageOrganizationResponsibilityTypes) return false;
    const release = tryAcquire();
    if (!release) return false;
    try {
      const { changed } = await mutation();
      if (changed) message.success(successMessage);
      else message.info("无需修改");
      return true;
    } catch (error) {
      message.error(error instanceof Error ? error.message : "责任类型操作失败");
      return false;
    } finally {
      await reload();
      release();
    }
  }

  function submit({ description, ...values }: FormValues) {
    const input = { ...values, name: values.name.trim(), description: description?.trim() ? description : null };
    if (!editing) return save(() => createOrganizationResponsibilityType(input), "责任类型已创建");
    const patch = editPatch(editing, input);
    if (Object.keys(patch).length === 0) {
      message.info("无需修改");
      return false;
    }
    return save(() => updateOrganizationResponsibilityType({ code: editing.code, patch }), "责任类型已更新");
  }

  const actionColumn: TableColumnsType<OrganizationResponsibilityTypeView> = [
    {
      title: "操作",
      key: "actions",
      render: (_, type) => {
        const action = type.enabled ? "停用" : "启用";
        return (
          <Space>
            <Button
              type="link"
              size="small"
              disabled={loading || saving}
              onClick={() => setForm({ kind: "edit", type })}
            >
              编辑
            </Button>
            <Popconfirm
              title={`确认${action}责任类型「${type.name}」？`}
              okText="确认"
              cancelText="取消"
              disabled={loading || saving}
              onConfirm={async () => {
                await save(
                  () => setOrganizationResponsibilityTypeEnabled({ code: type.code, enabled: !type.enabled }),
                  `责任类型已${action}`,
                );
              }}
            >
              <Button type="link" size="small" danger={type.enabled} disabled={loading || saving}>
                {action}
              </Button>
            </Popconfirm>
          </Space>
        );
      },
    },
  ];

  return (
    <PageContainer title={false} breadcrumbRender={false}>
      <Card
        size="small"
        title={
          canManageOrganizationResponsibilityTypes && (
            <Button type="primary" disabled={saving} onClick={() => setForm({ kind: "create" })}>
              新建责任类型
            </Button>
          )
        }
      >
        {saving && <span role="status">正在保存责任类型，请稍候。</span>}
        {error ? (
          <Alert type="error" showIcon title={error} action={<Button onClick={() => void reload()}>重试</Button>} />
        ) : (
          <Table<OrganizationResponsibilityTypeView>
            size="small"
            scroll={{ x: 680 }}
            rowKey="code"
            loading={loading}
            dataSource={types}
            pagination={false}
            columns={canManageOrganizationResponsibilityTypes ? [...columns, ...actionColumn] : columns}
          />
        )}
      </Card>
      {canManageOrganizationResponsibilityTypes && form && (
        <ModalForm<FormValues>
          title={editing ? "编辑责任类型" : "新建责任类型"}
          open
          name="organization-responsibility-type"
          initialValues={editing ?? { displayOrder: 0 }}
          modalProps={{ mask: { closable: false }, okText: "保存" }}
          onOpenChange={(open) => {
            if (!open) setForm(null);
          }}
          onFinish={async (values) => submit(values)}
        >
          <ProFormText
            name="code"
            label="编码"
            validateFirst
            fieldProps={{ readOnly: editing !== null, maxLength: 64 }}
            rules={[
              { required: true, message: "请输入责任类型编码" },
              {
                validator: async (_: unknown, value: unknown) => {
                  const parsed = OrganizationResponsibilityTypeCodeSchema.safeParse(value);
                  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message);
                },
              },
            ]}
          />
          <ProFormText
            name="name"
            label="名称"
            validateFirst
            fieldProps={{ maxLength: 128 }}
            rules={[
              { required: true, whitespace: true, message: "请输入责任类型名称" },
              {
                validator: async (_: unknown, value: unknown) => {
                  if (!OrganizationResponsibilityTypeNameSchema.safeParse(value).success) {
                    throw new Error("名称须为 1 至 128 个有效字符");
                  }
                },
              },
            ]}
          />
          <ProFormTextArea
            name="description"
            label="说明"
            fieldProps={{ maxLength: 1024 }}
            rules={[
              {
                validator: async (_: unknown, value: unknown) => {
                  if (!OrganizationResponsibilityTypeDescriptionSchema.safeParse(value ?? null).success) {
                    throw new Error("说明最多 1024 个有效字符");
                  }
                },
              },
            ]}
          />
          <ProFormSelect
            name="assignmentCardinality"
            label="任命基数"
            options={[
              { value: OrganizationResponsibilityAssignmentCardinality.Single, label: "单人" },
              { value: OrganizationResponsibilityAssignmentCardinality.Multiple, label: "多人" },
            ]}
            extra={editing && "多人改为单人前，每个目标组织最多只能有一条此类型的开放任命。"}
            rules={[{ required: true, message: "请选择任命基数" }]}
          />
          <ProFormDigit
            name="displayOrder"
            label="展示顺序"
            validateFirst
            fieldProps={{ precision: 0, min: -2147483648, max: 2147483647 }}
            extra={editing && "修改名称或展示顺序后，已发布的用户目录文档将异步更新。"}
            rules={[
              { required: true, message: "请输入展示顺序" },
              {
                validator: async (_: unknown, value: unknown) => {
                  if (!OrganizationResponsibilityTypeSchema.shape.displayOrder.safeParse(value).success) {
                    throw new Error("展示顺序须为 32 位整数");
                  }
                },
              },
            ]}
          />
        </ModalForm>
      )}
    </PageContainer>
  );
}
