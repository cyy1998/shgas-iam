import {
  affectedConfigFields,
  type ConfigFormEvent,
  type ConfigFormState,
  configChanges,
  type RecoveryReason,
  transitionConfigForm,
  validateConfigUpdate,
} from "@admin/domain/system-config";
import { listSystemConfigSections, updateSystemConfigSection } from "@admin/services/system-config";
import type { SystemConfigSectionRecord as SystemConfigSection } from "@iam/contracts-directory";
import { Alert, App, Button, Card, Col, Flex, Form, Input, InputNumber, Row, Switch, Tag, Typography } from "antd";
import dayjs from "dayjs";
import { useId, useReducer } from "react";
import EnabledPositionSelect from "./EnabledPositionSelect";
import { type ConfigField, getSectionDefinition } from "./section-fields";

const recoveryMessages: Record<RecoveryReason, string> = {
  conflict: "此区段已被其他管理员更新。重新加载最新配置后，可重新编辑。",
  unconfirmed: "保存结果无法确认。请重新加载最新配置，核对保存结果后再编辑。",
};

const selectValues = (values: Record<string, unknown>) => (Object.keys(values).length > 0 ? values : undefined);

function renderControl(field: ConfigField, savedPositionCode: string) {
  switch (field.control) {
    case "switch":
      return <Switch />;
    case "number":
      return <InputNumber suffix={field.unit} style={{ width: "100%" }} />;
    case "text":
      return <Input />;
    case "position":
      return <EnabledPositionSelect savedCode={savedPositionCode} />;
  }
}

export default function SystemConfigSectionForm({ initialSection }: { initialSection: SystemConfigSection }) {
  const [state, dispatch] = useReducer(transitionConfigForm, {
    section: initialSection,
    revision: 0,
    status: { kind: "editing" },
  });
  const titleId = useId();

  return (
    <section aria-labelledby={titleId}>
      <SectionEditor key={state.revision} state={state} titleId={titleId} dispatch={dispatch} />
    </section>
  );
}

function SectionEditor({
  state,
  titleId,
  dispatch,
}: {
  state: ConfigFormState;
  titleId: string;
  dispatch: (event: ConfigFormEvent) => void;
}) {
  const { section, status } = state;
  const [form] = Form.useForm<Record<string, unknown>>();
  const values = Form.useWatch(selectValues, { form, preserve: true });
  const { message } = App.useApp();
  const { title, description, fields } = getSectionDefinition(section.sectionKey);
  const { dirty, smsTemplateEdited } = configChanges(section, values);
  const savedPositionCode = section.sectionKey === "purveyor_registration" ? section.value.defaultPositionCode : "";

  function clearErrors(names: Iterable<string>) {
    form.setFields([...names].map((name) => ({ name, errors: [] })));
  }

  function fillFields(next: SystemConfigSection["value"]) {
    form.setFieldsValue(next);
    clearErrors(Object.keys(fields));
  }

  function handleValuesChange(changedValues: Record<string, unknown>) {
    clearErrors(affectedConfigFields(section.sectionKey, changedValues));
  }

  async function save(value: unknown) {
    if (status.kind !== "editing" || !dirty) return;
    const parsed = validateConfigUpdate(section, value);
    if (!parsed.success) {
      form.setFields(Object.keys(fields).map((name) => ({ name, errors: parsed.errors.get(name) ?? [] })));
      return;
    }

    clearErrors(Object.keys(fields));
    dispatch("save");
    const outcome = await updateSystemConfigSection(parsed.data);
    if (outcome.ok) {
      dispatch({ reconciled: outcome.result });
      if (outcome.changed) void message.success("配置已保存");
      else void message.info("配置未发生变化");
      return;
    }
    dispatch(outcome.failure);
    if (outcome.failure === "position-unavailable" && section.sectionKey === "purveyor_registration") {
      form.setFields([{ name: "defaultPositionCode", errors: ["请选择存在且已启用的岗位"] }]);
    } else if (outcome.failure === "position-unavailable" || outcome.failure === "rejected") {
      void message.error("配置保存被拒绝，请检查输入和权限后重试。");
    }
  }

  async function reload() {
    if (status.kind !== "recovery") return;
    dispatch("reload");
    try {
      const latest = (await listSystemConfigSections()).find(({ sectionKey }) => sectionKey === section.sectionKey);
      if (!latest) throw new Error("Missing system configuration section");
      dispatch({ reconciled: latest });
    } catch {
      dispatch("reload-failed");
      void message.error("重新加载配置失败，请重试。");
    }
  }

  const reasonId = useId();
  const recovering = status.kind === "recovery" || status.kind === "reloading";
  const saveHint = status.kind === "saving" ? "正在保存配置。" : !dirty ? "修改配置后可保存。" : undefined;
  return (
    <Card
      title={
        <Typography.Title id={titleId} level={2} style={{ margin: 0, fontSize: 18 }}>
          {title}
        </Typography.Title>
      }
      extra={
        <Flex align="center" gap="small" wrap>
          <Tag variant="filled">版本 {section.version}</Tag>
          <Typography.Text type="secondary">
            {section.updateTime ? `更新于 ${dayjs(section.updateTime).format("YYYY-MM-DD HH:mm:ss")}` : "尚未更新"}
          </Typography.Text>
        </Flex>
      }
    >
      <Typography.Paragraph type="secondary">{description}</Typography.Paragraph>
      <Form
        name={section.sectionKey}
        form={form}
        layout="vertical"
        initialValues={section.value}
        disabled={status.kind !== "editing"}
        onValuesChange={handleValuesChange}
        onFinish={save}
      >
        <Row gutter={16}>
          {Object.entries(fields).map(([name, field]) => (
            <Col key={name} xs={24} md={12} xl={8}>
              <Form.Item
                name={name}
                label={field.label}
                valuePropName={field.control === "switch" ? "checked" : "value"}
              >
                {renderControl(field, savedPositionCode)}
              </Form.Item>
            </Col>
          ))}
        </Row>
        <Flex vertical gap="middle">
          {smsTemplateEdited && (
            <Alert
              type="warning"
              showIcon
              title="修改欢迎短信签名或门户链接后，短信内容须匹配外部短信网关已审核的模板白名单。"
            />
          )}
          <Flex gap="small" align="center" justify="end" wrap>
            {!recovering && saveHint && (
              <Typography.Text id={reasonId} type="secondary" role="status">
                {saveHint}
              </Typography.Text>
            )}
            <Button
              aria-describedby={status.kind !== "editing" ? reasonId : undefined}
              onClick={() => fillFields(section.defaultValue)}
            >
              恢复默认
            </Button>
            <Button
              type="primary"
              htmlType="submit"
              aria-label="保存"
              loading={status.kind === "saving"}
              disabled={!dirty || status.kind !== "editing"}
              aria-describedby={recovering || saveHint ? reasonId : undefined}
            >
              保存
            </Button>
          </Flex>
        </Flex>
      </Form>
      {recovering && (
        <Alert
          style={{ marginTop: 16 }}
          type="warning"
          showIcon
          title={<span id={reasonId}>{recoveryMessages[status.reason]}</span>}
          action={
            <Button loading={status.kind === "reloading"} onClick={reload}>
              重新加载
            </Button>
          }
        />
      )}
    </Card>
  );
}
