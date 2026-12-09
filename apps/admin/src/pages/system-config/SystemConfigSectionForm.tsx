import {
  classifySystemConfigUpdateError,
  listSystemConfigSections,
  type SystemConfigSection,
  updateSystemConfigSection,
} from "@admin/services/system-config";
import { UpdateSystemConfigSectionInputSchema } from "@iam/contracts-directory";
import { Alert, App, Button, Card, Col, Flex, Form, Input, InputNumber, Row, Switch, Tag, Typography } from "antd";
import dayjs from "dayjs";
import { useId, useState } from "react";
import type { z } from "zod";
import EnabledPositionSelect from "./EnabledPositionSelect";
import { type ConfigField, getSectionDefinition } from "./section-fields";

type RecoveryReason = "conflict" | "unconfirmed";
type FormStatus = { kind: "editing" | "saving" } | { kind: "recovery" | "reloading"; reason: RecoveryReason };

const recoveryMessages: Record<RecoveryReason, string> = {
  conflict: "此区段已被其他管理员更新。重新加载最新配置后，可重新编辑。",
  unconfirmed: "保存结果无法确认。请重新加载最新配置，核对保存结果后再编辑。",
};

const selectValues = (values: Record<string, unknown>) => (Object.keys(values).length > 0 ? values : undefined);

function fieldError(issue: z.core.$ZodIssue) {
  if (issue.code === "too_small") {
    return issue.origin === "string" ? "请输入此项" : `请输入不小于 ${issue.minimum} 的整数`;
  }
  if (issue.code === "too_big") {
    return issue.origin === "string" ? `请输入不超过 ${issue.maximum} 个字符` : `请输入不大于 ${issue.maximum} 的整数`;
  }
  if (issue.code === "invalid_type")
    return issue.expected === "number" || issue.expected === "int" ? "请输入整数" : "请填写此项";
  return issue.message;
}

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
  const [snapshot, setSnapshot] = useState({ section: initialSection, revision: 0 });
  const titleId = useId();

  return (
    <section aria-labelledby={titleId}>
      <SectionEditor
        key={snapshot.revision}
        section={snapshot.section}
        titleId={titleId}
        onReconcile={(section) => setSnapshot(({ revision }) => ({ section, revision: revision + 1 }))}
      />
    </section>
  );
}

function SectionEditor({
  section,
  titleId,
  onReconcile,
}: {
  section: SystemConfigSection;
  titleId: string;
  onReconcile: (section: SystemConfigSection) => void;
}) {
  const [status, setStatus] = useState<FormStatus>({ kind: "editing" });
  const [form] = Form.useForm<Record<string, unknown>>();
  const values = Form.useWatch(selectValues, { form, preserve: true });
  const { message } = App.useApp();
  const { title, description, fields } = getSectionDefinition(section.sectionKey);
  const dirty = values !== undefined && Object.entries(section.value).some(([name, value]) => values[name] !== value);
  const purveyor = section.sectionKey === "purveyor_registration" ? section.value : undefined;
  const smsTemplateEdited =
    purveyor &&
    values &&
    (values.welcomeSignName !== purveyor.welcomeSignName || values.portalUrl !== purveyor.portalUrl);

  function clearErrors(names: Iterable<string>) {
    form.setFields([...names].map((name) => ({ name, errors: [] })));
  }

  function fillFields(next: SystemConfigSection["value"]) {
    form.setFieldsValue(next);
    clearErrors(Object.keys(fields));
  }

  function handleValuesChange(changedValues: Record<string, unknown>) {
    const names = new Set(Object.keys(changedValues));
    if (section.sectionKey === "sms_challenge" && names.has("hourlyLimit")) {
      names.add("dailyLimit");
    }
    clearErrors(names);
  }

  async function save(value: unknown) {
    if (status.kind !== "editing" || !dirty) return;
    const parsed = UpdateSystemConfigSectionInputSchema.safeParse({
      sectionKey: section.sectionKey,
      expectedVersion: section.version,
      value,
    });
    if (!parsed.success) {
      const errorsByField = new Map<string, string[]>();
      for (const issue of parsed.error.issues) {
        const name = issue.path[1];
        if (typeof name === "string") {
          const list = errorsByField.get(name) ?? [];
          list.push(fieldError(issue));
          errorsByField.set(name, list);
        }
      }
      form.setFields(Object.keys(fields).map((name) => ({ name, errors: errorsByField.get(name) ?? [] })));
      return;
    }

    clearErrors(Object.keys(fields));
    setStatus({ kind: "saving" });
    try {
      const { changed, result } = await updateSystemConfigSection(parsed.data);
      onReconcile(result);
      if (changed) void message.success("配置已保存");
      else void message.info("配置未发生变化");
    } catch (error) {
      const kind = classifySystemConfigUpdateError(error);
      if (kind === "conflict" || kind === "unconfirmed") {
        setStatus({ kind: "recovery", reason: kind });
        return;
      }
      setStatus({ kind: "editing" });
      if (kind === "position-unavailable" && section.sectionKey === "purveyor_registration") {
        form.setFields([{ name: "defaultPositionCode", errors: ["请选择存在且已启用的岗位"] }]);
      } else {
        void message.error("配置保存被拒绝，请检查输入和权限后重试。");
      }
    }
  }

  async function reload() {
    if (status.kind !== "recovery") return;
    const { reason } = status;
    setStatus({ kind: "reloading", reason });
    try {
      const latest = (await listSystemConfigSections()).find(({ sectionKey }) => sectionKey === section.sectionKey);
      if (!latest) throw new Error("Missing system configuration section");
      onReconcile(latest);
    } catch {
      setStatus({ kind: "recovery", reason });
      void message.error("重新加载配置失败，请重试。");
    }
  }

  const recovering = status.kind === "recovery" || status.kind === "reloading";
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
                {renderControl(field, purveyor?.defaultPositionCode ?? "")}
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
          <Flex gap="small" justify="end" wrap>
            <Button onClick={() => fillFields(section.defaultValue)}>恢复默认</Button>
            <Button
              type="primary"
              htmlType="submit"
              aria-label="保存"
              loading={status.kind === "saving"}
              disabled={!dirty || status.kind !== "editing"}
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
          title={recoveryMessages[status.reason]}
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
