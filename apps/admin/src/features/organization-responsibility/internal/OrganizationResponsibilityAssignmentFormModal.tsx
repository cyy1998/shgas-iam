import { requestEmploymentOptionsWithoutId } from "@admin/features/employment/employment-select-options";
import OrganizationTreeSelector from "@admin/features/organization-selector/OrganizationTreeSelector";
import {
  createOrganizationResponsibilityAssignment,
  type OrganizationResponsibilityAssignmentCreateInput,
  type OrganizationResponsibilityTypeView,
} from "@admin/services/organization-responsibility";
import { ModalForm, ProForm, ProFormSelect } from "@ant-design/pro-components";
import { OrganizationStatus } from "@iam/contracts-core";
import { Alert, Button, message } from "antd";

type Props = {
  open: boolean;
  orgCode?: string;
  types: readonly OrganizationResponsibilityTypeView[];
  typesLoading: boolean;
  typesError: string | null;
  onRetryTypes: () => void;
  onOpenChange: (open: boolean) => void;
  onFailure: () => void | Promise<void>;
  onSuccess: (id: number) => void;
};

type FormValues = Pick<OrganizationResponsibilityAssignmentCreateInput, "typeCode" | "employmentId"> & {
  targetOrganizationCode?: string;
};

export default function OrganizationResponsibilityAssignmentFormModal({
  open,
  orgCode,
  types,
  typesLoading,
  typesError,
  onRetryTypes,
  onOpenChange,
  onFailure,
  onSuccess,
}: Props) {
  const enabledTypes = types.filter((type) => type.enabled);
  const typeSelectionDisabled = typesLoading || enabledTypes.length === 0;

  return (
    <ModalForm<FormValues>
      title="新建责任任命"
      open={open}
      name="organization-responsibility-assignment-create"
      submitter={{ submitButtonProps: { disabled: typeSelectionDisabled } }}
      modalProps={{
        destroyOnHidden: true,
        mask: { closable: false },
        okText: "确定",
      }}
      onOpenChange={onOpenChange}
      onFinish={async (values) => {
        try {
          const targetOrganizationCode = orgCode ?? values.targetOrganizationCode;
          if (!targetOrganizationCode || typeSelectionDisabled) return false;
          if (!enabledTypes.some(({ code }) => code === values.typeCode)) {
            message.error("此责任类型已不可用，请重新选择");
            return false;
          }
          const created = await createOrganizationResponsibilityAssignment({
            orgCode: targetOrganizationCode,
            typeCode: values.typeCode,
            employmentId: values.employmentId,
          });
          message.success("责任任命已创建");
          onSuccess(created.result.id);
          return true;
        } catch (error) {
          message.error(error instanceof Error ? error.message : "创建责任任命失败");
          await onFailure();
          return false;
        }
      }}
    >
      {orgCode ? (
        <Alert type="info" showIcon title={`目标组织：${orgCode}`} style={{ marginBottom: 16 }} />
      ) : (
        <ProForm.Item
          name="targetOrganizationCode"
          label="目标组织"
          rules={[{ required: true, message: "请选择目标组织" }]}
        >
          <OrganizationTreeSelector
            visibleStatuses={[OrganizationStatus.Enable]}
            selectableStatuses={[OrganizationStatus.Enable]}
            placeholder="请选择目标组织"
          />
        </ProForm.Item>
      )}
      <ProFormSelect
        name="typeCode"
        label="责任类型"
        rules={[{ required: true, message: "请选择责任类型" }]}
        disabled={typeSelectionDisabled}
        fieldProps={{ loading: typesLoading }}
        extra={
          typesError ? (
            <Button type="link" onClick={onRetryTypes}>
              责任类型加载失败，重试
            </Button>
          ) : (
            !typesLoading && enabledTypes.length === 0 && "暂无启用的责任类型。"
          )
        }
        options={enabledTypes.map((type) => ({
          label: type.name,
          value: type.code,
        }))}
      />
      <ProFormSelect
        name="employmentId"
        label="任职"
        showSearch
        rules={[{ required: true, message: "请选择任职" }]}
        fieldProps={{
          filterOption: false,
          placeholder: "搜索用户、账号、组织或岗位",
          showSearch: true,
        }}
        request={requestEmploymentOptionsWithoutId}
      />
    </ModalForm>
  );
}
