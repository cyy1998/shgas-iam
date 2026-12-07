import styles from "@admin/components/detail/DetailDrawer.module.less";
import EmploymentPeriodField, { type EmploymentPeriodValue } from "@admin/components/employment/EmploymentPeriodField";
import type { EmploymentDetailVo, EmploymentUpdateParams } from "@admin/services/employment";
import { Button, Form, Input, Space } from "antd";
import { useState } from "react";

type EditValues = { period?: EmploymentPeriodValue; description?: string };

type Props = {
  employment: Pick<EmploymentDetailVo, "startTime" | "endTime" | "description">;
  canEditPeriod: boolean;
  canEditDescription: boolean;
  saving: boolean;
  onSave: (patch: EmploymentUpdateParams) => Promise<void>;
  onCancel: () => void;
  onDirtyChange: (dirty: boolean) => void;
};

export default function EmploymentEditForm({
  employment,
  canEditPeriod,
  canEditDescription,
  saving,
  onSave,
  onCancel,
  onDirtyChange,
}: Props) {
  const [initial] = useState(() => ({
    startTime: employment.startTime,
    endTime: employment.endTime,
    description: employment.description || null,
  }));
  const buildPatch = ({ period, description }: EditValues): EmploymentUpdateParams => {
    const patch: EmploymentUpdateParams = {};
    if (canEditPeriod) {
      const [start, end] = period ?? [null, null];
      if (start !== initial.startTime) patch.startTime = start;
      if (end !== initial.endTime) patch.endTime = end;
    }
    const note = description || null;
    if (canEditDescription && note !== initial.description) patch.description = note;
    return patch;
  };

  return (
    <Form<EditValues>
      name="employment-edit"
      layout="vertical"
      disabled={saving}
      initialValues={{ period: [initial.startTime, initial.endTime], description: initial.description ?? "" }}
      onValuesChange={(_, values) => onDirtyChange(Object.keys(buildPatch(values)).length > 0)}
      onFinish={async (values) => {
        const patch = buildPatch(values);
        if (Object.keys(patch).length === 0) {
          onCancel();
          return;
        }
        await onSave(patch);
      }}
    >
      {canEditPeriod && <EmploymentPeriodField />}
      {canEditDescription && (
        <Form.Item name="description" label="备注" rules={[{ max: 500, message: "备注最多500个字符" }]}>
          <Input.TextArea maxLength={500} showCount autoSize={{ minRows: 3, maxRows: 6 }} />
        </Form.Item>
      )}
      <Space size={8} className={styles["form-actions"]}>
        <Button type="primary" htmlType="submit" loading={saving}>
          保存
        </Button>
        <Button onClick={onCancel} disabled={saving}>
          取消
        </Button>
      </Space>
    </Form>
  );
}
