import {
  ArrowLeftOutlined,
  CheckCircleOutlined,
  KeyOutlined,
  LockOutlined,
  SafetyCertificateOutlined,
  UserOutlined,
} from "@ant-design/icons";
import { type PasswordResetResult, SMS_CODE_REGEX } from "@iam/contracts-auth";
import logoColorfulTextWhite from "@sso/assets/logo-colorful-text-white.png";
import { VerificationCodeInput } from "@sso/components/VerificationCodeInput";
import { useHumanVerification } from "@sso/hooks/useHumanVerification";
import { useSmsCodeCountdown } from "@sso/hooks/useSmsCodeCountdown";
import { ServiceError } from "@sso/lib/request";
import { getMaskedMobile, passwordReset, sendMessage } from "@sso/services/open";
import { confirmPasswordRule, passwordRule } from "@sso/utils/form-check";
import { getQuery } from "@sso/utils/url";
import { Button, Form, Input, Modal, Spin } from "antd";
import { useEffect, useState } from "react";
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
  const [account, setAccount] = useState<{ username: string; mobile: string }>();
  const [lookupMissing, setLookupMissing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<PasswordResetResult>();
  const { countdown, isCounting, startCountdown, restoreCountdown } = useSmsCodeCountdown(
    account ? JSON.stringify([account.username, account.mobile]) : undefined,
  );
  const [form1] = Form.useForm<Step1>();
  const [form2] = Form.useForm<Step2>();

  useEffect(() => {
    const username = getQuery("username");
    if (username) form1.setFieldValue("username", username);
  }, [form1]);

  const confirmAccount = async ({ username }: Step1) => {
    if (loading) return;
    setLoading(true);
    setLookupMissing(false);
    try {
      const { mobile } = await withHumanVerification("openUserInfoLookup", (capToken, imageCaptchaProof) =>
        getMaskedMobile({ username, capToken }, imageCaptchaProof),
      );
      if (mobile) setAccount({ username, mobile });
      else setLookupMissing(true);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
    } finally {
      setLoading(false);
    }
  };

  const submitPassword = async ({ code, newPassword }: Step2) => {
    if (!account || loading || result) return;
    const body = { username: account.username, phoneNumber: account.mobile, code, newPassword };
    setLoading(true);
    try {
      const next = await withHumanVerification("passwordReset", (capToken, imageCaptchaProof) =>
        passwordReset({ ...body, capToken }, imageCaptchaProof),
      );
      setResult(next);
      form2.resetFields();
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
    } finally {
      setLoading(false);
    }
  };

  const sendCode = async () => {
    if (!account || isCounting || loading || result) return;
    setLoading(true);
    try {
      const { retryAfterSeconds } = await withHumanVerification("sendSmsCode", (capToken, imageCaptchaProof) =>
        sendMessage({ username: account.username, usage: "password_reset", capToken }, imageCaptchaProof),
      );
      startCountdown(retryAfterSeconds);
    } catch (error) {
      restoreCountdown(error);
      if (!(error instanceof ServiceError)) throw error;
    } finally {
      setLoading(false);
    }
  };

  const goLogin = () => {
    const usp = new URLSearchParams(window.location.search);
    usp.delete("username");
    const query = usp.toString();
    void navigate(query ? `/login?${query}` : "/login");
  };

  return (
    <div className="reset-page">
      <div className="reset-shell">
        <section className="reset-hero" aria-label="密码安全">
          <div className="brand-top">
            <img src={logoColorfulTextWhite} alt="上海燃气" />
            <span>SHANGHAI GAS IAM</span>
          </div>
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
                  <Form.Item
                    label="验证码"
                    name="code"
                    rules={[{ required: true, pattern: SMS_CODE_REGEX, message: "请输入 6 位数字验证码" }]}
                  >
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
                    <Button size="large" disabled={loading} onClick={() => setAccount(undefined)}>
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
                    setLookupMissing(false);
                  }}
                >
                  <Form.Item label="用户名" name="username" rules={[{ required: true, message: "请输入用户名" }]}>
                    <Input size="large" placeholder="请输入用户名" prefix={<UserOutlined />} allowClear />
                  </Form.Item>
                  {lookupMissing && <p role="alert">无法获取绑定手机号</p>}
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
