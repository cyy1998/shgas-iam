import { getCustomAttributeFormPatch } from "@admin/domain/custom-attribute-form";
import CustomAttributeFields from "@admin/features/custom-attributes/CustomAttributeFields";
import { useCustomAttributeDefinitions } from "@admin/features/custom-attributes/useCustomAttributeDefinitions";
import { createOrganization, type OrganizationDetailVo, updateOrganization } from "@admin/services/organization";
import { getAdminAuthorizationReasonText } from "@admin/utils/authorization-reason";
import { ModalForm, ProFormSelect, ProFormText } from "@ant-design/pro-components";
import { getOrganizationStatusOptions, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { Alert, Button, Form, message } from "antd";
import { useId } from "react";

type Props = {
  open: boolean;
  mode: "create-root" | "create-child" | "edit";
  initialValues?: OrganizationDetailVo | null;
  parentCode?: string | null;
  canManageCustomAttributes?: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess?: () => void;
};

const orgTypeOptions = Object.values(OrganizationType).map((t) => ({
  label: t,
  value: t,
}));

const titleMap: Record<Props["mode"], string> = {
  "create-root": "新建根组织",
  "create-child": "新建下级组织",
  edit: "编辑组织",
};

export default function OrgFormModal({
  open,
  mode,
  initialValues,
  parentCode,
  canManageCustomAttributes = false,
  onOpenChange,
  onSuccess,
}: Props) {
  const codeHintId = useId();
  const statusHintId = useId();
  const isEdit = mode === "edit";
  const [form] = Form.useForm<Parameters<typeof createOrganization>[0]>();
  const loadDefinitions = open && canManageCustomAttributes && !isEdit;
  const { state: attributes, reload } = useCustomAttributeDefinitions("organization", loadDefinitions);
  const definitions = isEdit
    ? (initialValues?.customAttributeDefinitions ?? [])
    : loadDefinitions && attributes.status === "ready"
      ? attributes.definitions
      : [];
  const canChangeStatus = !isEdit || initialValues?.allowedActions.changeStatus.allowed !== false;
  const changeStatusReason = isEdit
    ? getAdminAuthorizationReasonText(initialValues?.allowedActions.changeStatus.reason ?? null)
    : undefined;

  return (
    <ModalForm
      clearOnDestroy
      form={form}
      title={titleMap[mode]}
      open={open}
      onOpenChange={onOpenChange}
      initialValues={
        isEdit && initialValues
          ? {
              orgCode: initialValues.orgCode,
              orgName: initialValues.orgName,
              orgType: initialValues.orgType,
              status: initialValues.status,
              customAttributes: initialValues.customAttributes,
            }
          : {
              orgType: OrganizationType.Department,
              status: OrganizationStatus.Enable,
            }
      }
      modalProps={{
        destroyOnHidden: true,
        mask: { closable: false },
        okText: "确定",
      }}
      onFinish={async (values) => {
        const customAttributes = getCustomAttributeFormPatch(
          (code) => form.isFieldTouched(["customAttributes", code]),
          definitions,
          form.getFieldsValue().customAttributes,
        );
        const attributePatch = customAttributes === undefined ? {} : { customAttributes };
        try {
          const orgName = values.orgName.trim();
          if (isEdit && initialValues) {
            const outcome = await updateOrganization(initialValues.orgCode, {
              ...attributePatch,
              orgName,
              orgType: values.orgType,
              ...(canChangeStatus && values.status !== initialValues.status ? { status: values.status } : {}),
            });
            message.success(outcome.changed ? "更新成功" : "无需修改");
          } else {
            const outcome = await createOrganization({
              ...attributePatch,
              orgCode: values.orgCode.trim(),
              orgName,
              orgType: values.orgType,
              parentCode: mode === "create-child" ? (parentCode ?? null) : null,
              status: OrganizationStatus.Enable,
            });
            message.success(outcome.changed ? "创建成功" : "无需修改");
          }
          onSuccess?.();
          return true;
        } catch (err) {
          message.error(err instanceof Error ? err.message : "操作失败");
          return false;
        }
      }}
    >
      {isEdit && canChangeStatus && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 16 }}
          message="若改为暂停或停用，服务端会全量检查当前组织及全部下级组织的开放责任任命。"
        />
      )}
      <ProFormText
        name="orgCode"
        label="组织编码"
        extra={isEdit && <span id={codeHintId}>组织编码创建后不可修改。</span>}
        fieldProps={{ "aria-describedby": isEdit ? codeHintId : undefined }}
        disabled={isEdit}
        rules={[
          {
            transform: (value: unknown) => (typeof value === "string" ? value.trim() : value),
            required: true,
            max: 64,
            message: "请输入不超过64个字符的组织编码",
          },
        ]}
      />
      <ProFormText
        name="orgName"
        label="组织名称"
        rules={[
          {
            transform: (value: unknown) => (typeof value === "string" ? value.trim() : value),
            required: true,
            message: "请输入组织名称",
          },
        ]}
      />
      <ProFormSelect name="orgType" label="组织类型" options={orgTypeOptions} rules={[{ required: true }]} />
      {mode === "create-child" && (
        <ProFormText
          label="上级组织"
          initialValue={parentCode ?? ""}
          disabled
          fieldProps={{ "aria-label": "上级组织", value: parentCode ?? "" }}
        />
      )}
      <ProFormSelect
        name="status"
        label="状态"
        disabled={!canChangeStatus}
        extra={changeStatusReason && <span id={statusHintId}>{changeStatusReason}</span>}
        fieldProps={{ "aria-describedby": changeStatusReason ? statusHintId : undefined }}
        options={getOrganizationStatusOptions()
          .filter((o) => isEdit || o.value === OrganizationStatus.Enable)
          .map((o) => ({
            label: o.label,
            value: o.value,
          }))}
        rules={[{ required: true }]}
      />
      {loadDefinitions && attributes.status === "loading" && <p role="status">正在加载自定义属性…</p>}
      {loadDefinitions && attributes.status === "error" && (
        <Alert type="error" title="自定义属性加载失败" action={<Button onClick={reload}>重试</Button>} />
      )}
      <CustomAttributeFields definitions={definitions} />
    </ModalForm>
  );
}
