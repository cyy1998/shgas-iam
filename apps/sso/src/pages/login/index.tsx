import {
  CheckCircleOutlined,
  LockOutlined,
  LoginOutlined,
  MobileOutlined,
  QrcodeOutlined,
  SafetyCertificateOutlined,
  UserOutlined,
} from "@ant-design/icons";
import type { LoginResult } from "@iam/contracts-auth";
import logo from "@sso/assets/logo.png";
import { BrandHeader } from "@sso/components/BrandHeader";
import { APP_TITLE, BRAND_NAME } from "@sso/constants/config";
import type { LoginContinuation } from "@sso/domain/login-continuation";
import type { SubmissionCoordinator } from "@sso/domain/login-entry-controller";
import { forgotPasswordTarget, initialLoginState, loginFailure, switchLoginMode } from "@sso/domain/login-workflow";
import { useHumanVerification } from "@sso/features/human-verification/useHumanVerification";
import { login, mobileLogin } from "@sso/services/auth";
import { sendMessage } from "@sso/services/open";
import { Alert, Button, Form, Modal, message, Tabs } from "antd";
import { type ReactNode, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { LoginGuardNotice } from "./components/LoginGuardNotice";
import { MobileBindingStep } from "./components/MobileBindingStep";
import { PasswordLoginForm, type PasswordLoginValues } from "./components/PasswordLoginForm";
import { SmsLoginForm, type SmsLoginValues } from "./components/SmsLoginForm";
import { UnsafeEntryNotice } from "./components/UnsafeEntryNotice";
import { WechatQrLogin } from "./components/WechatQrLogin";
import { useLoginEntry } from "./hooks/useLoginEntry";
import { useLoginSms } from "./hooks/useLoginSms";
import "./index.less";

function reportLoginError(error: unknown, method: "password" | "sms") {
  const failure = loginFailure(error, method);
  if (!failure) return;
  if (failure.kind === "modal") {
    Modal.error({ centered: true, title: "登录失败", content: failure.message, okText: "确定" });
  } else {
    message.error(failure.message);
  }
}

type LoginCardProps = {
  clientLabel: string;
  continuation: LoginContinuation;
  reauth: boolean;
  canWechatQr: boolean;
  submission: SubmissionCoordinator;
  submitting: boolean;
};

function LoginCardHeader({
  clientLabel,
  centered,
  children,
}: {
  clientLabel: string;
  centered?: boolean;
  children?: ReactNode;
}) {
  return (
    <>
      <div className="login-card-top">
        <div className="client-badge" title={clientLabel}>
          <SafetyCertificateOutlined />
          <span className="client-name">{clientLabel}</span>
        </div>
        {children}
      </div>

      <div className={centered ? "login-header login-header-centered" : "login-header"}>
        <img src={logo} alt={BRAND_NAME} />
        <div>
          <div className="title-zh">欢迎登录</div>
          <div className="title-en">{APP_TITLE}</div>
        </div>
      </div>
    </>
  );
}

function AuthenticationStep({
  clientLabel,
  continuation,
  reauth,
  canWechatQr,
  submission,
  submitting,
  onSuggestBinding,
}: LoginCardProps & { onSuggestBinding: () => void }) {
  const { verify, captcha, cancel: cancelVerification } = useHumanVerification();
  const navigate = useNavigate();
  const { search } = useLocation();
  const [loginState, setLoginState] = useState(() => initialLoginState(search));
  const oidc = continuation.protocol === "oidc" ? { oidcReturn: continuation.handle } : {};
  const { mode, showWechatQr } = loginState;
  const [pwdForm] = Form.useForm<PasswordLoginValues>();
  const wechatQrActive = canWechatQr && showWechatQr;
  const sms = useLoginSms(submission, (phoneNumber) =>
    verify("sendSmsCode", (capToken, imageCaptchaProof) =>
      sendMessage({ phoneNumber, usage: "login", capToken }, imageCaptchaProof),
    ),
  );

  const changeMode = (key: string) => {
    if (submission.isSubmitting()) return;
    const next = switchLoginMode(loginState, key);
    if (next === loginState) return;
    cancelVerification();
    setLoginState(next);
  };

  const handleForgotPassword = () => {
    void navigate(forgotPasswordTarget(search, pwdForm.getFieldValue("username")));
  };

  async function authenticate(method: "password" | "sms", operation: () => Promise<LoginResult>) {
    await submission.run(async ({ isCurrent, continueNow }) => {
      try {
        const { nextStep } = await operation();
        if (!isCurrent()) return;
        if (nextStep === "suggest_mobile_binding") onSuggestBinding();
        else continueNow();
      } catch (error) {
        if (isCurrent()) reportLoginError(error, method);
      }
    });
  }

  function handlePwdLogin(values: PasswordLoginValues) {
    return authenticate("password", () =>
      verify("passwordLogin", (capToken, imageCaptchaProof) =>
        login(
          { username: values.username.trim(), password: values.password, capToken, ...oidc },
          { imageCaptchaProof },
        ),
      ),
    );
  }

  function handleSmsLogin(values: SmsLoginValues) {
    return authenticate("sms", () =>
      verify("mobileLogin", (capToken, imageCaptchaProof) =>
        mobileLogin({ ...values, capToken, ...oidc }, { imageCaptchaProof }),
      ),
    );
  }

  return (
    <>
      <LoginCardHeader clientLabel={clientLabel} centered={wechatQrActive}>
        {canWechatQr && (
          <Button
            className="login-mode-switch"
            type="text"
            icon={wechatQrActive ? <UserOutlined aria-hidden /> : <QrcodeOutlined aria-hidden />}
            iconPlacement="end"
            disabled={submitting}
            onClick={() => changeMode("wechat")}
          >
            {wechatQrActive ? "账号登录" : "企业微信扫码登录"}
          </Button>
        )}
      </LoginCardHeader>
      {reauth && <Alert type="info" showIcon title={`「${clientLabel}」要求重新验证身份，请选择一种登录方式继续。`} />}

      {!wechatQrActive && (
        <Tabs
          activeKey={mode}
          onChange={changeMode}
          centered
          items={[
            { key: "PWD", label: "密码登录", disabled: submitting },
            { key: "SMS", label: "手机登录", disabled: submitting },
          ]}
        />
      )}

      {canWechatQr && (
        <WechatQrLogin
          submitting={submitting}
          active={wechatQrActive}
          continuation={continuation}
          submission={submission}
        />
      )}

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

      {mode === "SMS" && !wechatQrActive && (
        <SmsLoginForm
          {...sms}
          submitting={submitting}
          captcha={captcha}
          onValuesChange={cancelVerification}
          submitIcon={<LoginOutlined />}
          submitText="安全登录"
          onSubmit={handleSmsLogin}
        />
      )}
    </>
  );
}

function LoginCard(props: LoginCardProps) {
  const [step, setStep] = useState<"authenticate" | "suggest_mobile_binding">("authenticate");
  if (step === "authenticate") {
    return <AuthenticationStep {...props} onSuggestBinding={() => setStep("suggest_mobile_binding")} />;
  }
  return (
    <>
      <LoginCardHeader clientLabel={props.clientLabel} />
      <MobileBindingStep submission={props.submission} submitting={props.submitting} />
    </>
  );
}

export default function LoginPage() {
  const { search } = useLocation();
  const { entry, retry, submission, submitting } = useLoginEntry(search);
  if (entry.status === "unsafe") return <UnsafeEntryNotice />;
  if (entry.status !== "login") return <LoginGuardNotice status={entry.status} onRetry={retry} />;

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
          <LoginCard {...entry} submission={submission} submitting={submitting} />
          <div className="login-footnote">
            <LockOutlined />
            <span>受保护的组织访问</span>
          </div>
        </div>
      </div>
    </div>
  );
}
