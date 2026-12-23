import { reportSmsSendError } from "@sso/components/feedback";
import type { SubmissionCoordinator } from "@sso/domain/login-entry-controller";
import { useSmsCodeCountdown } from "@sso/hooks/useSmsCodeCountdown";
import { PHONE_REGEX } from "@sso/utils/form-check";
import { message } from "antd";
import { useState } from "react";

export function useLoginSms(
  submission: SubmissionCoordinator,
  send: (phoneNumber: string) => Promise<{ retryAfterSeconds: number }>,
) {
  const [smsSending, setSmsSending] = useState(false);
  const { countdown, isCounting, startCountdown, restoreCountdown } = useSmsCodeCountdown();

  async function onSendCode(phoneNumber?: string) {
    if (isCounting || submission.isSubmitting() || smsSending) return;
    if (!phoneNumber || !PHONE_REGEX.test(phoneNumber)) {
      message.error("请填写正确的手机号");
      return;
    }
    try {
      setSmsSending(true);
      const { retryAfterSeconds } = await send(phoneNumber);
      startCountdown(retryAfterSeconds);
    } catch (error) {
      restoreCountdown(error);
      reportSmsSendError(error);
    } finally {
      setSmsSending(false);
    }
  }

  return { countdown, isCounting, smsSending, onSendCode };
}
