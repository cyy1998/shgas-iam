import { getCustomAttributeFormPatch } from "@admin/domain/custom-attribute-form";
import CustomAttributeFields from "@admin/features/custom-attributes/CustomAttributeFields";
import { useCustomAttributeDefinitions } from "@admin/features/custom-attributes/useCustomAttributeDefinitions";
import { createPosition, type PositionDetailVo, updatePosition } from "@admin/services/position";
import { ModalForm, ProFormSelect, ProFormText, ProFormTextArea } from "@ant-design/pro-components";
import { getPositionStatusOptions } from "@iam/contracts-core";
import { Alert, Button, Form, message } from "antd";
import { useId } from "react";

type Props = {
  open: boolean;
  initialValues?: PositionDetailVo | null;
  canManageCustomAttributes?: boolean;
  onOpenChange: (open: boolean) => void;
  afterClose?: () => void;
  onSuccess?: () => void;
};

const trimInput = (value: string | undefined) => value?.trim();

export default function PositionFormModal({
  open,
  initialValues,
  canManageCustomAttributes = false,
  onOpenChange,
  afterClose,
  onSuccess,
}: Props) {
  const codeHintId = useId();
  const isEdit = !!initialValues;
  const [form] = Form.useForm<Parameters<typeof createPosition>[0]>();
  const loadDefinitions = open && canManageCustomAttributes && !isEdit;
  const { state: attributes, reload } = useCustomAttributeDefinitions("position", loadDefinitions);
  const definitions = isEdit
    ? (initialValues?.customAttributeDefinitions ?? [])
    : loadDefinitions && attributes.status === "ready"
      ? attributes.definitions
      : [];

  return (
    <ModalForm
      form={form}
      clearOnDestroy
      title={isEdit ? "编辑岗位" : "新建岗位"}
      open={open}
      onOpenChange={onOpenChange}
      initialValues={
        initialValues
          ? {
              posCode: initialValues.posCode,
              posName: initialValues.posName,
              description: initialValues.description ?? "",
              status: initialValues.status,
              customAttributes: initialValues.customAttributes,
            }
          : { status: 1 }
      }
      modalProps={{
        destroyOnHidden: true,
        afterClose,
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
          if (initialValues) {
            const outcome = await updatePosition(initialValues.posCode, {
              ...attributePatch,
              posName: values.posName.trim(),
              description: values.description || null,
              ...(values.status !== initialValues.status ? { status: values.status } : {}),
            });
            message.success(outcome.changed ? "更新成功" : "无需修改");
          } else {
            const outcome = await createPosition({
              ...attributePatch,
              posCode: values.posCode.trim(),
              posName: values.posName.trim(),
              description: values.description || undefined,
              status: values.status,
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
      <ProFormText
        name="posCode"
        label="岗位编码"
        extra={isEdit && <span id={codeHintId}>岗位编码创建后不可修改。</span>}
        fieldProps={{ "aria-describedby": isEdit ? codeHintId : undefined }}
        disabled={isEdit}
        rules={[
          {
            transform: trimInput,
            required: true,
            whitespace: true,
            message: "请输入岗位编码",
          },
          {
            transform: trimInput,
            max: 64,
            message: "岗位编码最多64个字符",
          },
        ]}
      />
      <ProFormText
        name="posName"
        label="岗位名称"
        rules={[
          {
            transform: trimInput,
            required: true,
            whitespace: true,
            message: "请输入岗位名称",
          },
          {
            transform: trimInput,
            max: 128,
            message: "岗位名称最多128个字符",
          },
        ]}
      />
      <ProFormTextArea name="description" label="描述" />
      <ProFormSelect
        name="status"
        label="状态"
        options={getPositionStatusOptions().map((o) => ({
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
