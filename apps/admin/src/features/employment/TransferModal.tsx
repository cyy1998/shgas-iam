import OrganizationTreeSelector from "@admin/features/organization-selector/OrganizationTreeSelector";
import { type EmploymentDetailVo, transferEmployment } from "@admin/services/employment";
import { requestActivePositionOptions } from "@admin/services/employment-select-options";
import { getAdminAuthorizationReasonText } from "@admin/utils/authorization-reason";
import type { ProFormInstance } from "@ant-design/pro-components";
import {
  ModalForm,
  ProForm,
  ProFormRadio,
  ProFormSelect,
  ProFormText,
  ProFormTextArea,
} from "@ant-design/pro-components";
import { EmploymentDateSchema, getEmploymentDate } from "@iam/contracts-core";
import { Alert, Descriptions, message } from "antd";
import { useRef } from "react";
import { refreshAfterMutation } from "./internal/refresh-after-mutation";

type EmploymentTransferSource = Pick<
  EmploymentDetailVo,
  "id" | "isPrimary" | "organization" | "position" | "user" | "allowedActions"
>;

type Props = {
  open: boolean;
  employment: EmploymentTransferSource | null;
  onOpenChange: (open: boolean) => void;
  onSuccess?: (newEmploymentId: number) => Promise<void> | void;
};

function formatOrgPath(employment: EmploymentTransferSource) {
  return (
    employment.organization?.fullOrgPath?.map((node) => node.orgName).join(" / ") ||
    employment.organization.assignedOrg.orgName
  );
}

function formatUser(employment: EmploymentTransferSource) {
  return `${employment.user.name} (${employment.user.username})`;
}

function formatPosition(employment: EmploymentTransferSource) {
  return `${employment.position.posName} (${employment.position.posCode})`;
}

export default function TransferModal({ open, employment, onOpenChange, onSuccess }: Props) {
  const formRef = useRef<ProFormInstance>(undefined);

  const transferAllowed = employment?.allowedActions.transfer.allowed ?? false;

  const handleError = (err: unknown) => message.error(err instanceof Error ? err.message : "转岗失败");

  return (
    <ModalForm
      title={employment ? `转岗 — ${formatUser(employment)}` : "转岗"}
      open={open}
      onOpenChange={onOpenChange}
      formRef={formRef}
      modalProps={{
        destroyOnHidden: true,
        mask: { closable: false },
        okText: "确定",
      }}
      submitter={{ submitButtonProps: { disabled: !transferAllowed } }}
      onFinish={async (values) => {
        if (!employment || !transferAllowed) return false;
        if (typeof values.isPrimary !== "boolean") {
          message.warning("请选择新任职是否为主任职");
          return false;
        }
        let newEmploymentId: number;
        try {
          const outcome = await transferEmployment(employment.id, {
            newOrgCode: values.newOrgCode,
            newPosCode: values.newPosCode,
            isPrimary: values.isPrimary,
            description: values.description || null,
            endTime: values.endTime || null,
          });
          if (outcome.changed) message.success("转岗成功");
          else message.info("无需修改");
          newEmploymentId = outcome.result.id;
        } catch (err) {
          handleError(err);
          return false;
        }
        if (onSuccess) await refreshAfterMutation(() => onSuccess(newEmploymentId));
        return true;
      }}
    >
      {employment && !transferAllowed && (
        <Alert
          type="warning"
          showIcon
          message={getAdminAuthorizationReasonText(employment.allowedActions.transfer.reason)}
        />
      )}
      <Alert
        type="warning"
        showIcon
        style={{ marginBottom: 16 }}
        message="原任职及其未结束的责任任命在转岗当天结束。新任职当天生效，如需继续承担责任，请重新任命。"
      />
      {employment && (
        <Descriptions
          size="small"
          bordered
          column={1}
          style={{ marginBottom: 16 }}
          items={[
            {
              label: "原组织路径",
              children: formatOrgPath(employment),
            },
            {
              label: "原岗位",
              children: formatPosition(employment),
            },
            { label: "原主岗", children: employment.isPrimary ? "是" : "否" },
          ]}
        />
      )}
      <ProForm.Item name="newOrgCode" label="新任职组织" rules={[{ required: true, message: "请选择新任职组织" }]}>
        <OrganizationTreeSelector placeholder="请选择新的实际任职组织" />
      </ProForm.Item>
      <ProFormSelect
        name="newPosCode"
        label="新岗位"
        showSearch
        rules={[{ required: true }]}
        fieldProps={{ filterOption: false }}
        request={requestActivePositionOptions}
      />
      <ProFormRadio.Group
        name="isPrimary"
        label="新任职主任职"
        rules={[{ required: true, message: "请选择新任职是否为主任职" }]}
        options={[
          { label: "主任职", value: true },
          { label: "非主任职", value: false },
        ]}
      />
      <ProFormText
        name="endTime"
        label="新任职截止日"
        extra="按北京时间，须晚于转岗当天。新任职有效至截止日前一天，留空表示长期有效。"
        fieldProps={{ type: "date" }}
        rules={[
          {
            validator: async (_, value?: string) => {
              if (!value) return;
              if (!EmploymentDateSchema.safeParse(value).success) throw new Error("请输入有效日期");
              if (value <= getEmploymentDate(new Date())) throw new Error("新任职截止日须晚于转岗当天");
            },
          },
        ]}
      />
      <ProFormTextArea
        name="description"
        label="备注"
        rules={[{ max: 500, message: "备注最多500个字符" }]}
        fieldProps={{ maxLength: 500, showCount: true }}
      />
    </ModalForm>
  );
}
