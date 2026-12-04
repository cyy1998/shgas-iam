export type SmsChallengeScope =
  | { purpose: "login"; userId: number; phone: string }
  | { purpose: "password_reset"; userId: number; phone: string }
  | { purpose: "bind_mobile"; userId: number; phone: string }
  | { purpose: "wechat_bind"; requestId: string; userId: number; phone: string };

export type SmsChallengeConsumeResult = "verified" | "missing_or_expired" | "invalid" | "exhausted";

export interface SmsChallengeConfig {
  ttlSeconds: number;
  maxAttempts: number;
  cooldownSeconds: number;
  hourlyLimit: number;
  dailyLimit: number;
  maxConcurrentSends: number;
  activeKeyVersion: string;
  peppersByVersion: ReadonlyMap<string, Buffer>;
}

export interface SmsChallengeRedisPort {
  eval(script: string, keyCount: number, ...args: (string | number)[]): Promise<unknown>;
}
