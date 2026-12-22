import type { SingleFlight } from "@admin/hooks/useSingleFlight";
import { createDelegation, type DelegationVo, updateDelegation } from "@admin/services/delegation";
import { DatePicker, Descriptions, Form, type FormInstance, Input, Modal, message } from "antd";
import type { Dayjs } from "dayjs";
import DelegationObjectSelect from "./DelegationObjectSelect";

export type DelegationFormValues = {
  delegatorUsername: string;
  delegateeUsername: string;
  clientId: number;
  orgCode: string;
  startTime: Dayjs;
  endTime: Dayjs;
  description?: string;
};

export function DelegationFormModal({
  form,
  open,
  editing,
  saving,
  tryAcquire,
  onClose,
  onSaved,
  onWriteError,
}: {
  form: FormInstance<DelegationFormValues>;
  open: boolean;
  editing: DelegationVo | undefined;
  saving: boolean;
  tryAcquire: SingleFlight["tryAcquire"];
  onClose: () => void;
  onSaved: (changed: boolean) => Promise<void>;
  onWriteError: (cause: unknown) => void;
}) {
  const submit = async () => {
    const release = tryAcquire();
    if (!release) return;
    try {
      const values = await form.validateFields().catch(() => null);
      if (!values) return;
      const startTime =
        editing && values.startTime.isSame(editing.startTime, "minute")
          ? new Date(editing.startTime)
          : values.startTime.startOf("minute").toDate();
      const endTime =
        editing && values.endTime.isSame(editing.endTime, "minute")
          ? new Date(editing.endTime)
          : values.endTime.startOf("minute").toDate();
      if (startTime >= endTime) {
        message.error("结束时间必须晚于开始时间");
        return;
      }
      const period = { startTime, endTime, description: values.description ?? null };
      const outcome = editing
        ? await updateDelegation(editing.id, period)
        : await createDelegation({
            ...period,
            delegatorUsername: values.delegatorUsername,
            delegateeUsername: values.delegateeUsername,
            clientId: values.clientId,
            orgCode: values.orgCode,
          });
      await onSaved(outcome.changed);
    } catch (cause) {
      onWriteError(cause);
    } finally {
      release();
    }
  };
  return (
    <Modal
      open={open}
      title={editing ? "编辑委托" : "新建委托"}
      closable={!saving}
      keyboard={!saving}
      mask={{ closable: false }}
      onCancel={() => {
        if (!saving) onClose();
      }}
      onOk={() => {
        void submit();
      }}
      confirmLoading={saving}
      destroyOnHidden
    >
      {saving && <span role="status">正在保存委托，请稍候。</span>}
      {editing && (
        <Descriptions
          column={1}
          items={[
            { key: "users", label: "委托双方", children: `${editing.delegatorName} → ${editing.delegateeName}` },
            { key: "client", label: "应用", children: editing.client.clientName },
            { key: "org", label: "组织范围", children: `${editing.organizationScope.orgName}及下级` },
          ]}
        />
      )}
      <Form name="delegation-editor" form={form} layout="vertical" preserve={false} clearOnDestroy disabled={saving}>
        {!editing && (
          <>
            <Form.Item name="delegatorUsername" label="委托人" rules={[{ required: true }]}>
              <DelegationObjectSelect kind="user" purpose="create" />
            </Form.Item>
            <Form.Item name="delegateeUsername" label="受托人" rules={[{ required: true }]}>
              <DelegationObjectSelect kind="user" purpose="create" />
            </Form.Item>
            <Form.Item name="clientId" label="应用" rules={[{ required: true }]}>
              <DelegationObjectSelect kind="client" purpose="create" />
            </Form.Item>
            <Form.Item name="orgCode" label="组织范围" rules={[{ required: true }]}>
              <DelegationObjectSelect kind="organization" purpose="create" />
            </Form.Item>
          </>
        )}
        <Form.Item name="startTime" label="开始时间" rules={[{ required: true }]}>
          <DatePicker
            showTime={{ format: "HH:mm" }}
            format="YYYY-MM-DD HH:mm"
            placeholder="请选择开始时间"
            style={{ width: "100%" }}
          />
        </Form.Item>
        <Form.Item name="endTime" label="结束时间" rules={[{ required: true }]}>
          <DatePicker
            showTime={{ format: "HH:mm" }}
            format="YYYY-MM-DD HH:mm"
            placeholder="请选择结束时间"
            style={{ width: "100%" }}
          />
        </Form.Item>
        <Form.Item name="description" label="说明">
          <Input.TextArea maxLength={500} showCount />
        </Form.Item>
      </Form>
    </Modal>
  );
}
