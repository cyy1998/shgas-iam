import { MobileOutlined } from "@ant-design/icons";
import { reportSmsSubmissionError } from "@sso/components/feedback";
import type { SubmissionCoordinator } from "@sso/domain/login-entry-controller";
import { mobileSet, sendMobileBindingCode } from "@sso/services/account";
import { Button } from "antd";
import { useLoginSms } from "../hooks/useLoginSms";
import { SmsLoginForm, type SmsLoginValues } from "./SmsLoginForm";

export function MobileBindingStep({
  submission,
  submitting,
}: {
  submission: SubmissionCoordinator;
  submitting: boolean;
}) {
  const sms = useLoginSms(submission, sendMobileBindingCode);

  async function bindMobile(values: SmsLoginValues) {
    await submission.run(async ({ isCurrent, continueNow }) => {
      try {
        await mobileSet(values);
        continueNow();
      } catch (error) {
        if (isCurrent()) reportSmsSubmissionError(error, "重新获取验证码");
      }
    });
  }

  return (
    <>
      <div className="mobile-binding-tip">
        您的账号尚未绑定手机号，为保障账户安全并及时接收重要通知，建议先完成绑定。
      </div>
      <SmsLoginForm
        {...sms}
        submitting={submitting}
        submitIcon={<MobileOutlined />}
        submitText="绑定手机号"
        onSubmit={bindMobile}
      />
      <Button className="skip-btn" type="link" disabled={submitting} onClick={submission.continueNow}>
        跳过
      </Button>
    </>
  );
}
