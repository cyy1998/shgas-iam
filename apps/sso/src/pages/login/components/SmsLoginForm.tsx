import { LockOutlined, MobileOutlined } from "@ant-design/icons";
import { normalizeMobileNumber } from "@iam/contracts-auth";
import { VerificationCodeInput } from "@sso/components/VerificationCodeInput";
import { phoneRule, smsCodeRule } from "@sso/utils/form-check";
import { Button, Form, Input } from "antd";
import type { ReactNode } from "react";

export type SmsLoginValues = {
  phoneNumber: string;
  code: string;
};

type SmsLoginFormProps = {
  countdown: number;
  isCounting: boolean;
  smsSending: boolean;
  submitting: boolean;
  captcha?: ReactNode;
  submitIcon: ReactNode;
  submitText: string;
  onSendCode: (phoneNumber: string | undefined) => void | Promise<void>;
  onValuesChange?: () => void;
  onSubmit: (values: SmsLoginValues) => void | Promise<void>;
};

export function SmsLoginForm({
  countdown,
  isCounting,
  smsSending,
  submitting,
  captcha,
  submitIcon,
  submitText,
  onSendCode,
  onValuesChange,
  onSubmit,
}: SmsLoginFormProps) {
  const [form] = Form.useForm<SmsLoginValues>();

  return (
    <Form
      form={form}
      layout="vertical"
      onFinish={(values) => {
        if (!smsSending) return onSubmit(values);
      }}
      onValuesChange={onValuesChange}
      requiredMark={false}
    >
      <Form.Item label="手机号" name="phoneNumber" required normalize={normalizeMobileNumber} rules={[phoneRule]}>
        <Input size="large" placeholder="请输入手机号" prefix={<MobileOutlined />} />
      </Form.Item>
      <Form.Item label="验证码" name="code" rules={[smsCodeRule]}>
        <VerificationCodeInput
          format={"sms-otp"}
          placeholder="验证码"
          prefix={<LockOutlined />}
          buttonDisabled={isCounting || smsSending || submitting}
          buttonText={smsSending && !captcha ? "发送中" : countdown <= 0 ? "获取验证码" : `${countdown} s`}
          onSendCode={() => {
            void onSendCode(form.getFieldValue("phoneNumber"));
          }}
        />
      </Form.Item>
      {captcha}
      <Button
        className="login-submit"
        type="primary"
        size="large"
        htmlType="submit"
        icon={submitIcon}
        loading={submitting && !captcha}
        disabled={smsSending || submitting}
      >
        {submitText}
      </Button>
    </Form>
  );
}
