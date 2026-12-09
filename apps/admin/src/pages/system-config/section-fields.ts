import type { SystemConfigSectionKey, SystemConfigValueMap } from "@iam/contracts-directory";

export type ConfigField =
  | { label: string; control: "number"; unit?: "秒" | "毫秒" | "次" | "位" }
  | { label: string; control: "switch" | "text" | "position" };

type SectionDefinition<Key extends SystemConfigSectionKey> = {
  title: string;
  description: string;
  fields: Record<keyof SystemConfigValueMap[Key], ConfigField>;
};

const sections = {
  login_restriction: {
    title: "登录失败锁定",
    description: "在失败统计窗口内达到阈值后，账号将被暂时锁定。",
    fields: {
      failureThreshold: { label: "登录失败阈值", control: "number", unit: "次" },
      failureWindowSeconds: { label: "失败统计窗口", control: "number", unit: "秒" },
      restrictionDurationSeconds: { label: "锁定时长", control: "number", unit: "秒" },
    },
  },
  sms_challenge: {
    title: "短信验证码与限流",
    description: "设置验证码有效期、验证尝试次数和发送频率。",
    fields: {
      ttlSeconds: { label: "验证码有效期", control: "number", unit: "秒" },
      maxAttempts: { label: "最大尝试次数", control: "number", unit: "次" },
      cooldownSeconds: { label: "发送冷却时间", control: "number", unit: "秒" },
      hourlyLimit: { label: "每小时发送上限", control: "number", unit: "次" },
      dailyLimit: { label: "每日发送上限", control: "number", unit: "次" },
      sendIpRateLimit: { label: "单 IP 窗口内发送上限", control: "number", unit: "次" },
      sendIpWindowMs: { label: "单 IP 发送统计窗口", control: "number", unit: "毫秒" },
    },
  },
  human_verification: {
    title: "人机校验与图形验证码",
    description: "设置触发校验的风险阈值、Cap 挑战参数和图形验证码的签发频率。",
    fields: {
      capEnabled: { label: "启用 Cap 人机校验", control: "switch" },
      imageCaptchaEnabled: { label: "启用图形验证码", control: "switch" },
      windowSeconds: { label: "风险统计窗口", control: "number", unit: "秒" },
      loginFailureThreshold: { label: "登录失败触发阈值", control: "number", unit: "次" },
      lookupThreshold: { label: "查询触发阈值", control: "number", unit: "次" },
      capChallengeCount: { label: "Cap 挑战数量", control: "number" },
      capChallengeDifficulty: { label: "Cap 挑战难度", control: "number" },
      imageCaptchaIpRateLimit: { label: "单 IP 每分钟签发上限", control: "number", unit: "次" },
    },
  },
  session: {
    title: "会话有效期",
    description: "设置新建 IAM 根会话和应用会话的有效期。",
    fields: {
      userSessionTtlSeconds: { label: "IAM 根会话有效期", control: "number", unit: "秒" },
      clientSessionTtlSeconds: { label: "应用会话有效期", control: "number", unit: "秒" },
    },
  },
  account_policy: {
    title: "账号与密码策略",
    description: "设置管理后台生成随机密码时使用的长度。",
    fields: {
      generatedPasswordLength: { label: "随机密码长度", control: "number", unit: "位" },
    },
  },
  purveyor_registration: {
    title: "供应商注册",
    description: "设置供应商注册使用的默认岗位，以及欢迎短信中的签名和门户链接。",
    fields: {
      defaultPositionCode: { label: "默认岗位", control: "position" },
      welcomeSignName: { label: "欢迎短信签名", control: "text" },
      portalUrl: { label: "供应商门户 URL", control: "text" },
    },
  },
} satisfies { [Key in SystemConfigSectionKey]: SectionDefinition<Key> };

export function getSectionDefinition(key: SystemConfigSectionKey): {
  title: string;
  description: string;
  fields: Record<string, ConfigField>;
} {
  return sections[key];
}
