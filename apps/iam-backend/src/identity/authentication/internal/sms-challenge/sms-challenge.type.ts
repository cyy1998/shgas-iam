import type { SystemConfigValueMap } from "@iam/contracts-directory";

export type SmsChallengeScope =
  | { purpose: "login"; userId: number; phone: string }
  | { purpose: "password_reset"; userId: number; phone: string }
  | { purpose: "bind_mobile"; userId: number; phone: string }
  | { purpose: "wechat_bind"; requestId: string; userId: number; phone: string };

export type SmsChallengeConsumeResult = "verified" | "missing_or_expired" | "invalid" | "exhausted";

export interface SmsChallengeConfig {
  maxConcurrentSends: number;
  activeKeyVersion: string;
  peppersByVersion: ReadonlyMap<string, Buffer>;
}

export type SmsChallengePolicy = Pick<
  SystemConfigValueMap["sms_challenge"],
  "ttlSeconds" | "maxAttempts" | "cooldownSeconds" | "hourlyLimit" | "dailyLimit"
>;

export interface SmsChallengeRedisPort {
  eval(script: string, keyCount: number, ...args: (string | number)[]): Promise<unknown>;
}
