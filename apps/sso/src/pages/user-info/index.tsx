import {
  ArrowLeftOutlined,
  BankOutlined,
  IdcardOutlined,
  LockOutlined,
  MobileOutlined,
  SafetyCertificateOutlined,
  UserOutlined,
} from "@ant-design/icons";
import { normalizeMobileNumber } from "@iam/contracts-auth";
import { reportServiceError, reportSmsSendError, reportSmsSubmissionError } from "@sso/components/feedback";
import { VerificationCodeInput } from "@sso/components/VerificationCodeInput";
import { useSmsCodeCountdown } from "@sso/hooks/useSmsCodeCountdown";
import { mobileSet, passwordChange, sendMobileBindingCode } from "@sso/services/account";
import type { Employment } from "@sso/types/api";
import { confirmPasswordRule, passwordRule, phoneRule, smsCodeRule } from "@sso/utils/form-check";
import { assignBrowserLocation } from "@sso/utils/navigation";
import { getQuery, getReturnTarget } from "@sso/utils/url";
import { Alert, Button, Form, Input, message, Spin, Table, Tabs } from "antd";
import { useState } from "react";
import { useNavigate } from "react-router";
import DelegationSettings from "./components/DelegationSettings";
import TopBar from "./components/TopBar";
import { useUserInfoSession } from "./hooks/useUserInfoSession";
import "./index.less";
import {
  formatProjectionCompany,
  formatProjectionOrganizationPath,
  formatProjectionPosition,
} from "@sso/domain/user-info-projection";

type TabKey = "password" | "mobile";

export default function UserInfoPage() {
  const navigate = useNavigate();
  const { userInfo, userInfoStatus, authConfig, loadUserInfo } = useUserInfoSession();
  const [activeKey, setActiveKey] = useState<TabKey>("password");
  const [submitting, setSubmitting] = useState(false);
  const [smsSending, setSmsSending] = useState(false);
  const { countdown, isCounting, startCountdown, restoreCountdown } = useSmsCodeCountdown();
  const [pwdForm] = Form.useForm();
  const [mobileForm] = Form.useForm();

  const sendCode = async () => {
    if (!mobileForm.getFieldValue("phoneNumber")) {
      message.error("请填写手机号");
      return;
    }
    if (isCounting || smsSending || submitting) return;
    const values = await mobileForm.validateFields(["phoneNumber"]).catch(() => undefined);
    if (!values) return;
    try {
      setSmsSending(true);
      const { retryAfterSeconds } = await sendMobileBindingCode(values.phoneNumber);
      startCountdown(retryAfterSeconds);
    } catch (error) {
      restoreCountdown(error);
      reportSmsSendError(error);
    } finally {
      setSmsSending(false);
    }
  };

  const submitPassword = async () => {
    const v = await pwdForm.validateFields().catch(() => undefined);
    if (!v) return;
    setSubmitting(true);
    try {
      await passwordChange({
        oldPassword: v.oldPassword,
        newPassword: v.newPassword,
      });
      message.success("更换成功！");
      pwdForm.resetFields();
    } catch (error) {
      reportServiceError(error);
    } finally {
      setSubmitting(false);
    }
  };

  const submitMobile = async () => {
    const v = await mobileForm.validateFields().catch(() => undefined);
    if (!v) return;
    setSubmitting(true);
    try {
      await mobileSet({ phoneNumber: v.phoneNumber, code: v.code });
      message.success("更换成功！");
      mobileForm.resetFields();
      void loadUserInfo();
    } catch (error) {
      reportSmsSubmissionError(error, "重新获取验证码");
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = () => {
    if (activeKey === "password") return submitPassword();
    return submitMobile();
  };

  const back = () => {
    const target = getReturnTarget(getQuery("client"));
    if (target !== null) {
      assignBrowserLocation(target);
    } else {
      void navigate(-1);
    }
  };

  return (
    <div className="user-info-page">
      <TopBar userInfo={userInfo} authConfig={authConfig} />
      <main className="user-info-body">
        <section className="profile-hero">
          <Button type="text" className="back-btn" icon={<ArrowLeftOutlined />} onClick={back}>
            返回
          </Button>
          <div className="hero-content">
            <div>
              <div className="hero-kicker">Account Center</div>
              <h1>个人设置</h1>
              <p>查看组织岗位信息，管理账号安全与应用委托。</p>
            </div>
            <div className="hero-badge">
              <SafetyCertificateOutlined />
              <span>受保护的组织账号</span>
            </div>
          </div>
        </section>

        {userInfoStatus === "error" && (
          <Alert
            type="error"
            showIcon
            title="个人信息加载失败，请稍后重试"
            action={<Button onClick={() => void loadUserInfo()}>重试</Button>}
          />
        )}
        <Spin spinning={userInfoStatus === "loading"}>
          {userInfoStatus === "success" && (
            <div className="info-grid">
              <aside className="profile-panel">
                <div className="avatar-ring">{userInfo?.profile?.name?.[0] ?? <UserOutlined />}</div>
                <div className="profile-name">{userInfo?.profile?.name ?? "-"}</div>
                <div className="profile-username">{userInfo?.profile?.username ?? "-"}</div>

                <div className="profile-meta">
                  <div className="meta-item">
                    <MobileOutlined />
                    <div>
                      <span>绑定手机号</span>
                      <strong>{userInfo?.profile?.phone || "未绑定"}</strong>
                    </div>
                  </div>
                  <div className="meta-item">
                    <IdcardOutlined />
                    <div>
                      <span>岗位数量</span>
                      <strong>{userInfo?.profile?.employments?.length ?? 0}</strong>
                    </div>
                  </div>
                </div>
              </aside>

              <section className="workspace-panel">
                <Tabs
                  className="settings-tabs"
                  defaultActiveKey="security"
                  items={[
                    {
                      key: "security",
                      label: "账号安全",
                      children: (
                        <>
                          <div className="panel-heading">
                            <div>
                              <div className="section-kicker">
                                <BankOutlined />
                                岗位信息
                              </div>
                              <h2>组织任职</h2>
                            </div>
                          </div>

                          <Table<Employment>
                            rowKey={(employment) => `${employment.organization.code}:${employment.position.code}`}
                            size="middle"
                            pagination={false}
                            dataSource={userInfo?.profile?.employments ?? []}
                            columns={[
                              {
                                title: "公司",
                                dataIndex: ["organization", "path"],
                                render: (_value, row) => formatProjectionCompany(row),
                              },
                              {
                                title: "组织",
                                dataIndex: ["organization", "name"],
                                render: (_value, row) => formatProjectionOrganizationPath(row),
                              },
                              {
                                title: "岗位",
                                dataIndex: ["position", "name"],
                                render: (_value, row) => formatProjectionPosition(row),
                              },
                            ]}
                          />

                          <div className="security-panel">
                            <div className="panel-heading">
                              <div>
                                <div className="section-kicker">
                                  <LockOutlined />
                                  账户安全
                                </div>
                                <h2>安全设置</h2>
                              </div>
                            </div>

                            <Tabs
                              activeKey={activeKey}
                              onChange={(k) => setActiveKey(k as TabKey)}
                              items={[
                                {
                                  key: "password",
                                  label: (
                                    <span className="tab-label">
                                      <LockOutlined />
                                      更改密码
                                    </span>
                                  ),
                                },
                                {
                                  key: "mobile",
                                  label: (
                                    <span className="tab-label">
                                      <MobileOutlined />
                                      绑定手机号
                                    </span>
                                  ),
                                },
                              ]}
                            />

                            {activeKey === "password" && (
                              <Form form={pwdForm} layout="vertical" requiredMark={false}>
                                <Form.Item
                                  label="当前密码"
                                  name="oldPassword"
                                  rules={[{ required: true, message: "请输入密码" }]}
                                >
                                  <Input.Password size="large" placeholder="请输入当前密码" prefix={<LockOutlined />} />
                                </Form.Item>
                                <Form.Item label="新密码" name="newPassword" rules={[passwordRule]}>
                                  <Input.Password size="large" placeholder="请输入新密码" prefix={<LockOutlined />} />
                                </Form.Item>
                                <Form.Item
                                  label="确认密码"
                                  name="newCopyPassword"
                                  dependencies={["newPassword"]}
                                  rules={[confirmPasswordRule(() => pwdForm.getFieldValue("newPassword"))]}
                                >
                                  <Input.Password
                                    size="large"
                                    placeholder="请再次输入新密码"
                                    prefix={<LockOutlined />}
                                  />
                                </Form.Item>
                              </Form>
                            )}

                            {activeKey === "mobile" && (
                              <Form form={mobileForm} layout="vertical" requiredMark={false}>
                                <div className="current-mobile">
                                  <span>当前手机号</span>
                                  <strong>{userInfo?.profile?.phone || "-"}</strong>
                                </div>
                                <Form.Item
                                  label="新手机号"
                                  name="phoneNumber"
                                  normalize={normalizeMobileNumber}
                                  rules={[phoneRule]}
                                >
                                  <Input size="large" placeholder="请输入手机号" prefix={<MobileOutlined />} />
                                </Form.Item>
                                <Form.Item label="验证码" name="code" rules={[smsCodeRule]}>
                                  <VerificationCodeInput
                                    format="sms-otp"
                                    placeholder="请输入验证码"
                                    prefix={<LockOutlined />}
                                    buttonDisabled={isCounting || smsSending || submitting}
                                    buttonText={
                                      smsSending ? "发送中" : countdown <= 0 ? "获取验证码" : `${countdown} s`
                                    }
                                    onSendCode={sendCode}
                                  />
                                </Form.Item>
                              </Form>
                            )}

                            <div className="submit-row">
                              <Button
                                type="primary"
                                size="large"
                                loading={submitting}
                                disabled={activeKey === "mobile" && smsSending}
                                onClick={handleSubmit}
                              >
                                保存设置
                              </Button>
                            </div>
                          </div>
                        </>
                      ),
                    },
                    {
                      key: "delegation",
                      label: "委托设置",
                      children: (
                        <div className="delegation-tab">
                          <DelegationSettings />
                        </div>
                      ),
                    },
                  ]}
                />
              </section>
            </div>
          )}
        </Spin>
      </main>
    </div>
  );
}
