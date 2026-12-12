import {
  ArrowLeftOutlined,
  CheckCircleOutlined,
  KeyOutlined,
  LockOutlined,
  SafetyCertificateOutlined,
  UserOutlined,
} from "@ant-design/icons";
import { BrandHeader } from "@sso/components/BrandHeader";
import { reportServiceError, reportSmsSendError, reportSmsSubmissionError } from "@sso/components/feedback";
import { VerificationCodeInput } from "@sso/components/VerificationCodeInput";
import {
  initialResetState,
  resetPasswordTransition,
  resetSmsTarget,
  returnToLoginTarget,
} from "@sso/domain/reset-password-workflow";
import { useHumanVerification } from "@sso/features/human-verification/useHumanVerification";
import { useSmsCodeCountdown } from "@sso/hooks/useSmsCodeCountdown";
import { getMaskedMobile, passwordReset, sendMessage } from "@sso/services/open";
import { confirmPasswordRule, passwordRule, smsCodeRule } from "@sso/utils/form-check";
import { getQuery } from "@sso/utils/url";
import { Button, Form, Input, Modal, Spin } from "antd";
import { useEffect, useReducer } from "react";
import { useNavigate } from "react-router";
import "./index.less";

function StepBar({ current }: { current: 0 | 1 }) {
  const steps = [
    {
      title: "确认账号",
      desc: "识别您的身份",
      icon: <UserOutlined />,
    },
    {
      title: "设置密码",
      desc: "验证手机并更新密码",
      icon: <KeyOutlined />,
    },
  ];

  return (
    <div className="step-bar">
      {steps.map((step, index) => {
        const isDone = current > index;
        const isActive = current === index;
        return (
          <div className={`step-item${isActive ? " is-active" : ""}${isDone ? " is-done" : ""}`} key={step.title}>
            <div className="step-index">{isDone ? <CheckCircleOutlined /> : step.icon}</div>
            <div>
              <div className="step-title">{step.title}</div>
              <div className="step-desc">{step.desc}</div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

type Step1 = { username: string };
type Step2 = { code: string; newPassword: string; newPasswordCopy: string };

export default function ResetPasswordPage() {
  const { verify: withHumanVerification, captcha, cancel: cancelVerification } = useHumanVerification();
  const navigate = useNavigate();
  const [state, dispatch] = useReducer(resetPasswordTransition, initialResetState);
  const account = state.step === "lookup" ? undefined : state.account;
  const result = state.step === "complete" ? state.result : undefined;
  const loading = state.status !== "idle" && state.status !== "missing";
  const { countdown, isCounting, startCountdown, restoreCountdown } = useSmsCodeCountdown(resetSmsTarget(state));
  const [form1] = Form.useForm<Step1>();
  const [form2] = Form.useForm<Step2>();

  useEffect(() => {
    const username = getQuery("username");
    if (username) form1.setFieldValue("username", username);
  }, [form1]);

  const confirmAccount = async ({ username }: Step1) => {
    if (state.step !== "lookup" || loading) return;
    dispatch({ type: "check" });
    try {
      const { mobile } = await withHumanVerification("openUserInfoLookup", (capToken, imageCaptchaProof) =>
        getMaskedMobile({ username, capToken }, imageCaptchaProof),
      );
      dispatch({ type: "checked", username, mobile });
    } catch (error) {
      dispatch({ type: "settled" });
      reportServiceError(error);
    }
  };

  const submitPassword = async ({ code, newPassword }: Step2) => {
    if (state.step !== "password" || loading) return;
    const body = { username: state.account.username, phoneNumber: state.account.mobile, code, newPassword };
    dispatch({ type: "submit" });
    try {
      const next = await withHumanVerification("passwordReset", (capToken, imageCaptchaProof) =>
        passwordReset({ ...body, capToken }, imageCaptchaProof),
      );
      dispatch({ type: "completed", result: next });
      form2.resetFields();
    } catch (error) {
      dispatch({ type: "settled" });
      reportSmsSubmissionError(error, "在本页重新获取验证码");
    }
  };

  const sendCode = async () => {
    if (state.step !== "password" || isCounting || loading) return;
    dispatch({ type: "send" });
    try {
      const { retryAfterSeconds } = await withHumanVerification("sendSmsCode", (capToken, imageCaptchaProof) =>
        sendMessage({ username: state.account.username, usage: "password_reset", capToken }, imageCaptchaProof),
      );
      startCountdown(retryAfterSeconds);
    } catch (error) {
      restoreCountdown(error);
      reportSmsSendError(error);
    } finally {
      dispatch({ type: "settled" });
    }
  };

  const goLogin = () => {
    void navigate(returnToLoginTarget(window.location.search));
  };

  return (
    <div className="reset-page">
      <div className="reset-shell">
        <section className="reset-hero" aria-label="密码安全">
          <BrandHeader />
          <div className="hero-copy">
            <div className="hero-kicker">Account Recovery</div>
            <h1>重置登录密码</h1>
            <p>通过已绑定手机号完成身份校验，安全恢复您的统一身份账号访问。</p>
          </div>
          <div className="security-note">
            <SafetyCertificateOutlined />
            <span>密码重置完成后，请使用新密码重新登录相关业务系统。</span>
          </div>
        </section>

        <Spin spinning={loading && !captcha}>
          <div className="reset-card">
            <div className="reset-card-header">
              <div>
                <div className="reset-title">找回密码</div>
                <div className="reset-subtitle">按步骤完成账号验证与密码更新</div>
              </div>
              <div className="reset-header-actions">
                <Button className="reset-back-login" icon={<ArrowLeftOutlined />} onClick={goLogin} type="text">
                  返回登录
                </Button>
                <div className="reset-badge">
                  <LockOutlined />
                  <span>安全流程</span>
                </div>
              </div>
            </div>

            <StepBar current={account ? 1 : 0} />

            <div className="reset-form">
              {account ? (
                <Form
                  key="reset"
                  form={form2}
                  layout="vertical"
                  clearOnDestroy
                  onFinish={submitPassword}
                  onValuesChange={cancelVerification}
                >
                  <Form.Item label="绑定手机号">
                    <Input size="large" value={account.mobile} readOnly />
                  </Form.Item>
                  <Form.Item label="验证码" name="code" rules={[smsCodeRule]}>
                    <VerificationCodeInput
                      format="sms-otp"
                      placeholder="请输入验证码"
                      prefix={<LockOutlined />}
                      buttonDisabled={isCounting || loading}
                      buttonText={countdown <= 0 ? "获取验证码" : `${countdown} 秒后重试`}
                      onSendCode={sendCode}
                    />
                  </Form.Item>
                  <Form.Item label="新密码" name="newPassword" rules={[passwordRule]}>
                    <Input.Password
                      autoComplete="new-password"
                      size="large"
                      placeholder="请输入新密码"
                      prefix={<LockOutlined />}
                    />
                  </Form.Item>
                  <Form.Item
                    label="确认新密码"
                    name="newPasswordCopy"
                    dependencies={["newPassword"]}
                    rules={[confirmPasswordRule(() => form2.getFieldValue("newPassword"))]}
                  >
                    <Input.Password
                      autoComplete="new-password"
                      size="large"
                      placeholder="请再次输入新密码"
                      prefix={<LockOutlined />}
                    />
                  </Form.Item>
                  {captcha}
                  <div className="form-actions">
                    <Button size="large" disabled={loading} onClick={() => dispatch({ type: "back" })}>
                      上一步
                    </Button>
                    <Button type="primary" size="large" htmlType="submit" disabled={loading}>
                      确定
                    </Button>
                  </div>
                </Form>
              ) : (
                <Form
                  key="lookup"
                  form={form1}
                  layout="vertical"
                  onFinish={confirmAccount}
                  onValuesChange={() => {
                    cancelVerification();
                    dispatch({ type: "edit" });
                  }}
                >
                  <Form.Item label="用户名" name="username" rules={[{ required: true, message: "请输入用户名" }]}>
                    <Input size="large" placeholder="请输入用户名" prefix={<UserOutlined />} allowClear />
                  </Form.Item>
                  {state.status === "missing" && <p role="alert">无法获取绑定手机号</p>}
                  {captcha}
                  <div className="form-actions">
                    <Button type="primary" size="large" htmlType="submit" disabled={loading}>
                      下一步
                    </Button>
                  </div>
                </Form>
              )}
            </div>
          </div>
        </Spin>
      </div>

      <Modal
        className="reset-done-modal"
        open={result !== undefined}
        title="密码重置完成"
        closable={false}
        mask={{ closable: false }}
        keyboard={false}
        footer={
          <Button type="primary" onClick={goLogin}>
            去登录
          </Button>
        }
      >
        <p>已完成密码重置，请使用新密码重新登录。</p>
        {result?.sessionRevocation === "complete" && <p>本次选定的会话均已下线。</p>}
        {result?.sessionRevocation === "incomplete" && (
          <p role="alert">部分会话尚未确认下线。请重新登录后核对活跃会话，或联系管理员。</p>
        )}
        {result && result.revocationAudit !== "recorded" && (
          <p role="alert">会话撤销审计尚未确认，请联系管理员核对。</p>
        )}
      </Modal>
    </div>
  );
}
