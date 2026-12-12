import {
  CheckCircleOutlined,
  LockOutlined,
  LoginOutlined,
  MobileOutlined,
  QrcodeOutlined,
  SafetyCertificateOutlined,
  UserOutlined,
} from "@ant-design/icons";
import { AuthErrorCode } from "@iam/contracts-auth";
import { reportServiceError, reportSmsSendError, reportSmsSubmissionError } from "@sso/app/feedback";
import logo from "@sso/assets/logo.png";
import { BrandHeader } from "@sso/components/BrandHeader";
import { APP_TITLE, BRAND_NAME } from "@sso/constants/config";
import { useHumanVerification } from "@sso/features/human-verification/useHumanVerification";
import { useSmsCodeCountdown } from "@sso/hooks/useSmsCodeCountdown";
import { mobileSet, sendMobileBindingCode } from "@sso/services/account";
import { login, mobileLogin } from "@sso/services/auth";
import { sendMessage } from "@sso/services/open";
import { PHONE_REGEX } from "@sso/utils/form-check";
import { ServiceError } from "@sso/utils/service-error";
import { Alert, Button, Form, Modal, message, Tabs } from "antd";
import { useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { LoginGuardNotice } from "./components/LoginGuardNotice";
import { PasswordLoginForm, type PasswordLoginValues } from "./components/PasswordLoginForm";
import { SmsLoginForm, type SmsLoginValues } from "./components/SmsLoginForm";
import { UnsafeEntryNotice } from "./components/UnsafeEntryNotice";
import { WechatQrLogin } from "./components/WechatQrLogin";
import { useLoginEntry } from "./hooks/useLoginEntry";
import "./index.less";

type LoginMode = "PWD" | "SMS" | "BMN";

export default function LoginPage() {
  const { verify: withHumanVerification, captcha, cancel: cancelVerification } = useHumanVerification();
  const navigate = useNavigate();
  const { search } = useLocation();
  const [mode, setMode] = useState<LoginMode>(() => {
    const loginType = new URLSearchParams(search).get("loginType");
    return loginType === "SMS" || loginType === "PWD" ? loginType : "PWD";
  });
  const [showWechatQr, setShowWechatQr] = useState(false);
  const [smsSending, setSmsSending] = useState(false);
  const [pwdForm] = Form.useForm<PasswordLoginValues>();
  const { countdown, isCounting, startCountdown, restoreCountdown } = useSmsCodeCountdown();
  const { entry, retry, submission, submitting } = useLoginEntry(search);
  const canSwitchLogin = entry.status === "login" && entry.canWechatQr && mode !== "BMN";
  const wechatQrActive = canSwitchLogin && showWechatQr;

  const reportLoginError = (error: unknown, method: "password" | "sms") => {
    if (
      error instanceof ServiceError &&
      (error.code === AuthErrorCode.LoginFailed ||
        error.code === AuthErrorCode.InvalidLoginCredential ||
        (method === "sms" && error.code === AuthErrorCode.InvalidVerificationCode))
    ) {
      Modal.error({
        centered: true,
        title: "登录失败",
        content: error.message,
        okText: "确定",
      });
    } else {
      reportServiceError(error);
    }
  };

  const handleForgotPassword = () => {
    const params = new URLSearchParams(search);
    const username = pwdForm.getFieldValue("username");
    if (username) params.set("username", username);
    void navigate(`/reset-password?${params.toString()}`);
  };

  const handlePwdLogin = async (values: PasswordLoginValues) => {
    try {
      await submission.run(async ({ isCurrent, continueNow }) => {
        const data = await withHumanVerification("passwordLogin", (capToken, imageCaptchaProof) =>
          login({ username: values.username.trim(), password: values.password, capToken }, { imageCaptchaProof }),
        );
        if (!isCurrent()) return;
        if (data.isMobileSet) continueNow();
        else setMode("BMN");
      });
    } catch (error) {
      reportLoginError(error, "password");
    }
  };

  const handleSmsLogin = async (values: SmsLoginValues) => {
    try {
      await submission.run(async ({ continueNow }) => {
        await withHumanVerification("mobileLogin", (capToken, imageCaptchaProof) =>
          mobileLogin(
            { phoneNumber: values.phoneNumber.trim(), code: values.code.trim(), capToken },
            { imageCaptchaProof },
          ),
        );
        continueNow();
      });
    } catch (error) {
      reportLoginError(error, "sms");
    }
  };

  const handleBindMobile = async (values: SmsLoginValues) => {
    try {
      await submission.run(async ({ continueNow }) => {
        await mobileSet({ phoneNumber: values.phoneNumber.trim(), code: values.code.trim() });
        continueNow();
      });
    } catch (error) {
      reportSmsSubmissionError(error, "重新获取验证码");
    }
  };

  const handleSmsSubmit = (values: SmsLoginValues) => {
    if (smsSending) return;
    if (mode === "SMS") return handleSmsLogin(values);
    return handleBindMobile(values);
  };

  const sendSms = async (phoneNumber?: string) => {
    if (isCounting || submission.isSubmitting() || smsSending) return;
    if (!phoneNumber || !PHONE_REGEX.test(phoneNumber)) {
      message.error("请填写正确的手机号");
      return;
    }
    try {
      setSmsSending(true);
      if (mode === "BMN") {
        const { retryAfterSeconds } = await sendMobileBindingCode(phoneNumber);
        startCountdown(retryAfterSeconds);
        return;
      }
      const { retryAfterSeconds } = await withHumanVerification("sendSmsCode", (capToken, imageCaptchaProof) =>
        sendMessage({ phoneNumber, usage: "login", capToken }, imageCaptchaProof),
      );
      startCountdown(retryAfterSeconds);
    } catch (error) {
      restoreCountdown(error);
      reportSmsSendError(error);
    } finally {
      setSmsSending(false);
    }
  };

  if (entry.status === "unsafe") return <UnsafeEntryNotice />;
  if (entry.status !== "login") return <LoginGuardNotice status={entry.status} onRetry={retry} />;

  const { clientLabel, continuation, reauth, canWechatQr } = entry;

  return (
    <div className="login-page">
      <div className="login-shell">
        <section className="brand-panel" aria-label={APP_TITLE}>
          <BrandHeader />

          <div className="brand-copy">
            <div className="brand-kicker">Enterprise SSO</div>
            <h1>{APP_TITLE}</h1>
            <p>面向员工与业务系统的安全访问入口</p>
          </div>

          <div className="trust-strip">
            <div className="trust-item">
              <SafetyCertificateOutlined />
              <span>组织级安全</span>
            </div>
            <div className="trust-item">
              <CheckCircleOutlined />
              <span>集中授权</span>
            </div>
            <div className="trust-item">
              <MobileOutlined />
              <span>多方式认证</span>
            </div>
          </div>
        </section>

        <div className="login-card">
          <div className="login-card-top">
            <div className="client-badge" title={clientLabel}>
              <SafetyCertificateOutlined />
              <span className="client-name">{clientLabel}</span>
            </div>
            {canSwitchLogin && (
              <Button
                className="login-mode-switch"
                type="text"
                icon={wechatQrActive ? <UserOutlined aria-hidden /> : <QrcodeOutlined aria-hidden />}
                iconPlacement="end"
                disabled={submitting}
                onClick={() => {
                  if (submission.isSubmitting()) return;
                  cancelVerification();
                  setShowWechatQr(!wechatQrActive);
                }}
              >
                {wechatQrActive ? "账号登录" : "企业微信扫码登录"}
              </Button>
            )}
          </div>

          <div className={wechatQrActive ? "login-header login-header-centered" : "login-header"}>
            <img src={logo} alt={BRAND_NAME} />
            <div>
              <div className="title-zh">欢迎登录</div>
              <div className="title-en">{APP_TITLE}</div>
            </div>
          </div>

          {reauth && mode !== "BMN" && (
            <Alert type="info" showIcon title={`「${clientLabel}」要求重新验证身份，请选择一种登录方式继续。`} />
          )}

          {mode === "BMN" && (
            <div className="bmn-tip">您的账号尚未绑定手机号，为保障账户安全并及时接收重要通知，建议先完成绑定。</div>
          )}

          {mode !== "BMN" && !wechatQrActive && (
            <Tabs
              activeKey={mode}
              onChange={(key) => {
                if (submission.isSubmitting() || (key !== "PWD" && key !== "SMS")) return;
                cancelVerification();
                setMode(key);
              }}
              centered
              items={[
                { key: "PWD", label: "密码登录", disabled: submitting },
                { key: "SMS", label: "手机登录", disabled: submitting },
              ]}
            />
          )}

          {canWechatQr && <WechatQrLogin active={wechatQrActive} continuation={continuation} submission={submission} />}

          {mode === "PWD" && !wechatQrActive && (
            <PasswordLoginForm
              form={pwdForm}
              submitting={submitting}
              captcha={captcha}
              onValuesChange={cancelVerification}
              onForgotPassword={handleForgotPassword}
              onSubmit={handlePwdLogin}
            />
          )}

          {(mode === "SMS" || mode === "BMN") && !wechatQrActive && (
            <SmsLoginForm
              key={mode}
              countdown={countdown}
              isCounting={isCounting}
              smsSending={smsSending}
              submitting={submitting}
              captcha={captcha}
              onValuesChange={cancelVerification}
              submitIcon={mode === "BMN" ? <MobileOutlined /> : <LoginOutlined />}
              submitText={mode === "BMN" ? "绑定手机号" : "安全登录"}
              onSendCode={sendSms}
              onSubmit={handleSmsSubmit}
            />
          )}

          {mode === "BMN" && (
            <Button className="skip-btn" type="link" disabled={submitting} onClick={submission.continueNow}>
              跳过
            </Button>
          )}

          <div className="login-footnote">
            <LockOutlined />
            <span>受保护的组织访问</span>
          </div>
        </div>
      </div>
    </div>
  );
}
