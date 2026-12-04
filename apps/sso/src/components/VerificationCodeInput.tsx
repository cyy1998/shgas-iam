import { SMS_CODE_LENGTH, SMS_CODE_PATTERN } from "@iam/contracts-auth";
import type { InputProps } from "antd";
import { Button, Input, Space } from "antd";
import type { ReactNode } from "react";
import "./VerificationCodeInput.less";

type VerificationCodeInputProps = Pick<
  InputProps,
  "autoComplete" | "disabled" | "id" | "name" | "onBlur" | "onChange" | "placeholder" | "prefix" | "status" | "value"
> & {
  format?: "sms-otp";
  buttonDisabled?: boolean;
  buttonText: ReactNode;
  onSendCode: () => void;
};

export function VerificationCodeInput({
  buttonDisabled = false,
  buttonText,
  format,
  onSendCode,
  ...inputProps
}: VerificationCodeInputProps) {
  const smsOptions =
    format === "sms-otp"
      ? {
          maxLength: SMS_CODE_LENGTH,
          inputMode: "numeric" as const,
          autoComplete: "one-time-code",
          pattern: SMS_CODE_PATTERN,
        }
      : undefined;

  return (
    <Space.Compact block className="verification-code-input">
      <Input {...inputProps} {...smsOptions} size="large" />
      <Button
        className="verification-code-button"
        size="large"
        htmlType="button"
        disabled={buttonDisabled}
        onClick={onSendCode}
      >
        {buttonText}
      </Button>
    </Space.Compact>
  );
}
