import {
  CheckCircleOutlined,
  LockOutlined,
  LoginOutlined,
  MobileOutlined,
  QrcodeOutlined,
  SafetyCertificateOutlined,
  UserOutlined,
} from "@ant-design/icons";
import { ApiErrorCode } from "@iam/contracts";
import logo from "@sso/assets/logo.png";
import logoColorfulTextWhite from "@sso/assets/logo-colorful-text-white.png";
import { useHumanVerification } from "@sso/hooks/useHumanVerification";
import { useSmsCodeCountdown } from "@sso/hooks/useSmsCodeCountdown";
import { HumanVerificationCancelled } from "@sso/lib/human-verification";
import { ServiceError } from "@sso/lib/request";
import { mobileSet, sendMobileBindingCode } from "@sso/services/account";
import { login, mobileLogin } from "@sso/services/auth";
import { sendMessage } from "@sso/services/open";
import { Button, Form, Modal, message, Tabs } from "antd";
import { useCallback, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { LoginGuardNotice } from "./_components/LoginGuardNotice";
import { PasswordLoginForm, type PasswordLoginValues } from "./_components/PasswordLoginForm";
import { SmsLoginForm, type SmsLoginValues } from "./_components/SmsLoginForm";
import { UnsafeEntryNotice } from "./_components/UnsafeEntryNotice";
import { WechatQrLogin } from "./_components/WechatQrLogin";
import { useAuthCapabilities } from "./_hooks/useAuthCapabilities";
import { useLoginPageGuard } from "./_hooks/useLoginPageGuard";
import { useLoginRedirect } from "./_hooks/useLoginRedirect";
import "./index.less";

type LoginMode = "PWD" | "SMS" | "BMN";

export default function LoginPage() {
  const { verify: withHumanVerification, captcha, cancel: cancelVerification } = useHumanVerification();
  const navigate = useNavigate();
  const [mode, setMode] = useState<LoginMode>(() => {
    const loginType = new URLSearchParams(window.location.search).get("loginType");
    return loginType === "SMS" || loginType === "PWD" ? loginType : "PWD";
  });
  const [showWechatQr, setShowWechatQr] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submission = useRef<"idle" | "submitting" | "continuing">("idle");
  const beginSubmission = useCallback(() => {
    if (submission.current !== "idle") return false;
    submission.current = "submitting";
    setSubmitting(true);
    return true;
  }, []);
  const endSubmission = useCallback(() => {
    if (submission.current === "continuing") return;
    submission.current = "idle";
    setSubmitting(false);
  }, []);
  const [smsSending, setSmsSending] = useState(false);
  const [pwdForm] = Form.useForm<PasswordLoginValues>();
  const { countdown, isCounting, startCountdown, restoreCountdown } = useSmsCodeCountdown();
  const loginRedirect = useLoginRedirect();
  const {
    client,
    clientLabel,
    isContinuationReady,
    isUnsafeEntry,
    oidcReturn,
    redirectAfterLogin,
    redirectUrl,
    state,
    ssoReturn,
    authConfigStatus,
    loadAuthConfig,
  } = loginRedirect;
  const loginGuard = useLoginPageGuard({
    client: client ?? "",
    isContinuationReady,
    isUnsafeEntry,
    oidcReturn,
    redirectAfterLogin,
    redirectUrl,
    state,
    ssoReturn,
  });
  const authCapabilities = useAuthCapabilities({ isUnsafeEntry });
  const hasWechatContinuation = Boolean(oidcReturn || ssoReturn);
  const canWechatQr =
    loginGuard.status === "login" &&
    loginGuard.hasVerifiedLoginDecision &&
    hasWechatContinuation &&
    authCapabilities.wechatQrEnabled;
  const canSwitchLogin = canWechatQr && mode !== "BMN";
  const wechatQrActive = canSwitchLogin && showWechatQr;

  const continueAfterLogin = useCallback(() => {
    submission.current = "continuing";
    redirectAfterLogin();
  }, [redirectAfterLogin]);

  const wechatContinuation = useMemo(
    () => (oidcReturn ? { oidcReturn } : { client: client ?? "", redirectUrl, state, ssoReturn: ssoReturn ?? "" }),
    [client, oidcReturn, redirectUrl, state, ssoReturn],
  );

  const showLoginFailureModal = (msg: string) => {
    Modal.error({
      centered: true,
      title: "登录失败",
      content: msg,
      okText: "确定",
    });
  };

  const handleForgotPassword = () => {
    const params = new URLSearchParams(window.location.search);
    const username = pwdForm.getFieldValue("username");
    if (username) params.set("username", username);
    void navigate(`/reset-password?${params.toString()}`);
  };

  const handlePwdLogin = async (values: PasswordLoginValues) => {
    if (!beginSubmission()) return;
    try {
      const body = {
        username: values.username.trim(),
        password: values.password,
      };
      const data = await withHumanVerification("passwordLogin", (capToken, imageCaptchaProof) =>
        login({ ...body, capToken }, { suppressErrorMessage: true, imageCaptchaProof }),
      );
      if (!data.isMobileSet) {
        setMode("BMN");
        return;
      }
      continueAfterLogin();
    } catch (e) {
      if (e instanceof HumanVerificationCancelled) return;
      if (!(e instanceof ServiceError)) throw e;
      if (e.code === ApiErrorCode.LoginFailed || e.code === ApiErrorCode.InvalidLoginCredential) {
        showLoginFailureModal(e.message);
      } else {
        message.error(e.message);
      }
    } finally {
      endSubmission();
    }
  };

  const handleSmsLogin = async (values: SmsLoginValues) => {
    if (!beginSubmission()) return;
    try {
      const body = {
        phoneNumber: values.phoneNumber.trim(),
        code: values.code.trim(),
      };
      await withHumanVerification("mobileLogin", (capToken, imageCaptchaProof) =>
        mobileLogin({ ...body, capToken }, { suppressErrorMessage: true, imageCaptchaProof }),
      );
      continueAfterLogin();
    } catch (e) {
      if (e instanceof HumanVerificationCancelled) return;
      if (!(e instanceof ServiceError)) throw e;
      if (
        e.code === ApiErrorCode.InvalidVerificationCode ||
        e.code === ApiErrorCode.LoginFailed ||
        e.code === ApiErrorCode.InvalidLoginCredential
      ) {
        showLoginFailureModal(e.message);
      } else {
        message.error(e.message);
      }
    } finally {
      endSubmission();
    }
  };

  const handleBindMobile = async (values: SmsLoginValues) => {
    if (!beginSubmission()) return;
    try {
      await mobileSet({
        phoneNumber: values.phoneNumber.trim(),
        code: values.code.trim(),
      });
      continueAfterLogin();
    } catch (e) {
      if (!(e instanceof ServiceError)) throw e;
    } finally {
      endSubmission();
    }
  };

  const handleSmsSubmit = (values: SmsLoginValues) => {
    if (smsSending) return;
    if (mode === "SMS") return handleSmsLogin(values);
    return handleBindMobile(values);
  };

  const sendSms = async (phoneNumber?: string) => {
    if (isCounting || submitting || smsSending) return;
    if (!phoneNumber || !/^1\d{10}$/.test(phoneNumber)) {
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
    } catch (e) {
      restoreCountdown(e);
      if (!(e instanceof ServiceError || e instanceof HumanVerificationCancelled)) throw e;
    } finally {
      setSmsSending(false);
    }
  };

  if (isUnsafeEntry) {
    return <UnsafeEntryNotice />;
  }

  if (!oidcReturn && loginGuard.status !== "invalid_request" && authConfigStatus !== "success") {
    return (
      <LoginGuardNotice
        status={authConfigStatus === "error" ? "unavailable" : "checking"}
        onRetry={() => {
          void loadAuthConfig();
          loginGuard.retry();
        }}
      />
    );
  }

  if (loginGuard.status !== "login") {
    return (
      <LoginGuardNotice
        status={loginGuard.status as Exclude<typeof loginGuard.status, "login" | "unsafe">}
        onRetry={loginGuard.retry}
      />
    );
  }

  return (
    <div className="login-page">
      <div className="login-shell">
        <section className="brand-panel" aria-label="上海燃气身份认证平台">
          <div className="brand-top">
            <img src={logoColorfulTextWhite} alt="上海燃气" />
            <span>SHANGHAI GAS IAM</span>
          </div>

          <div className="brand-copy">
            <div className="brand-kicker">Enterprise SSO</div>
            <h1>统一身份认证</h1>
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
                  if (submission.current !== "idle") return;
                  cancelVerification();
                  setShowWechatQr(!wechatQrActive);
                }}
              >
                {wechatQrActive ? "账号登录" : "企业微信扫码登录"}
              </Button>
            )}
          </div>

          <div className={wechatQrActive ? "login-header login-header-centered" : "login-header"}>
            <img src={logo} alt="上海燃气" />
            <div>
              <div className="title-zh">欢迎登录</div>
              <div className="title-en">上海燃气身份认证平台</div>
            </div>
          </div>

          {mode === "BMN" && (
            <div className="bmn-tip">您的账号尚未绑定手机号，为保障账户安全并及时接收重要通知，建议先完成绑定。</div>
          )}

          {mode !== "BMN" && !wechatQrActive && (
            <Tabs
              activeKey={mode}
              onChange={(key) => {
                if (submission.current !== "idle" || (key !== "PWD" && key !== "SMS")) return;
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

          {canWechatQr && (
            <WechatQrLogin
              key={JSON.stringify([client, redirectUrl, state, ssoReturn, oidcReturn])}
              active={wechatQrActive}
              continuation={wechatContinuation}
              onContinue={continueAfterLogin}
              submitting={submitting}
              beginSubmission={beginSubmission}
              endSubmission={endSubmission}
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
            <Button className="skip-btn" type="link" disabled={submitting} onClick={redirectAfterLogin}>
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
