import type { CapClient } from "@backend/identity/authentication/human-verification";
import type { SmsClient } from "@backend/identity/authentication/sms-challenge";
import type { WechatClient } from "@backend/identity/authentication/wechat-qr";
import type { AfterCommitLoggerPort } from "@backend/platform/unit-of-work";
import type { Env } from "@backend/surfaces/auth/env";
import type Redis from "ioredis";
import type { Logger } from "pino";

export type LoggerPort = Pick<Logger, "debug" | "info" | "warn" | "error" | "child">;
export type RedisPort = Redis;

export interface PasswordHasherPort {
  hashPassword: (password: string) => Promise<string>;
  verifyPassword: (password: string, hash: string) => Promise<boolean>;
}

export interface RandomPort {
  uuid: () => string;
  integer: (min: number, max: number) => number;
  bytes: (size: number) => Uint8Array;
}

export interface ClockPort {
  now: () => number;
  nowDate: () => Date;
}

export interface ApiRuntimeConfig {
  env: Env;
  cap: {
    enabled: boolean;
    siteKey: string;
    secret: string;
    challengeTtlMs: number;
    tokenTtlSeconds: number;
  };
  humanVerification: {
    imageCaptchaEnabled: boolean;
    windowSeconds: number;
    loginFailureThreshold: number;
    lookupThreshold: number;
  };
  loginCredential: {
    activeKid: string;
    privateKeysByKid: Record<string, string>;
    maxSkewMs: number;
    nonceTtlSeconds: number;
  };
  sessionKernel: {
    namespace: string;
    userSessionTtlSeconds: number;
    clientSessionTtlSeconds: number;
  };
}

export interface ApiRuntimePorts {
  logger: Logger;
  afterCommitLogger: AfterCommitLoggerPort;
  redis: RedisPort;
  smsChallengeRedis: Pick<RedisPort, "eval" | "disconnect" | "ping">;
  passwordHasher: PasswordHasherPort;
  random: RandomPort;
  clock: ClockPort;
  config: ApiRuntimeConfig;
  integrations: {
    cap: Pick<CapClient, "createChallenge" | "redeemChallenge" | "validateToken">;
    wechat: Pick<WechatClient, "getWxUserId" | "getQrIdentity">;
    sms: SmsClient;
  };
}
