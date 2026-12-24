import { normalizeMobileNumber } from "@iam/contracts-auth";
import { VerificationCodeInput } from "@sso/components/VerificationCodeInput";
import { createSmsCodeRule, wechatPhoneRule } from "@sso/utils/form-check";
import { Button, Form, Input } from "antd";
import type { ReactNode } from "react";
import type { SmsLoginValues } from "./SmsLoginForm";

const wechatSmsCodeRule = createSmsCodeRule("请输入 6 位短信验证码");

export function WechatBindingSmsForm({
  countdown,
  sending,
  submitting,
  captcha,
  error,
  onChange,
  onSend,
  onSubmit,
}: {
  countdown: number;
  sending: boolean;
  submitting: boolean;
  captcha?: ReactNode;
  error?: string;
  onChange: () => void;
  onSend: (phoneNumber: string) => Promise<void>;
  onSubmit: (values: SmsLoginValues) => Promise<void>;
}) {
  const [form] = Form.useForm<SmsLoginValues>();
  const busy = sending || submitting;
  return (
    <Form
      name="wechat-binding-sms"
      form={form}
      layout="vertical"
      requiredMark={false}
      onValuesChange={onChange}
      onFinish={onSubmit}
    >
      <Form.Item
        label="IAM 已登记的手机号"
        name="phoneNumber"
        normalize={normalizeMobileNumber}
        rules={[wechatPhoneRule]}
      >
        <Input autoComplete="tel" inputMode="tel" disabled={busy} />
      </Form.Item>
      <Form.Item label="短信验证码" name="code" rules={[wechatSmsCodeRule]}>
        <VerificationCodeInput
          format="sms-otp"
          disabled={busy}
          buttonDisabled={busy || countdown > 0}
          buttonText={sending && !captcha ? "发送中" : countdown > 0 ? `${countdown} s` : "获取验证码"}
          onSendCode={async () => {
            const values = await form.validateFields(["phoneNumber"]).catch(() => undefined);
            if (values) await onSend(values.phoneNumber);
          }}
        />
      </Form.Item>
      {captcha}
      {error && <p role="alert">{error}</p>}
      <Button type="primary" htmlType="submit" loading={submitting && !captcha} disabled={busy}>
        验证并绑定企业微信
      </Button>
    </Form>
  );
}
