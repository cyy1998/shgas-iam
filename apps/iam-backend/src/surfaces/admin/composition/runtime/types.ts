import type { AfterCommitLoggerPort } from "@backend/platform/unit-of-work";
import type { Env } from "@backend/surfaces/admin/env";
import type { AdminClientCachePort } from "@backend/surfaces/admin/services/client/client.port";
import type Redis from "ioredis";
import type { Logger } from "pino";

export type LoggerPort = Pick<Logger, "debug" | "info" | "warn" | "error" | "child">;
export type RedisPort = Redis;

export interface PasswordHasherPort {
  hashPassword: (password: string) => Promise<string>;
}

export interface RandomPort {
  uuid: () => string;
  password: (length: number) => string;
  integer: (min: number, max: number) => number;
  bytes: (size: number) => Uint8Array;
}

export interface ClockPort {
  now: () => number;
  nowDate: () => Date;
}

export interface AdminApiRuntimeConfig {
  env: Env;
  auth: {
    adminClientCodes: string[];
  };
  sessionKernel: Env["sessionKernel"];
}

export interface AdminApiIntegrationPorts {
  clientCache: AdminClientCachePort;
}

export interface AdminApiRuntimePorts {
  logger: LoggerPort;
  afterCommitLogger: AfterCommitLoggerPort;
  redis: RedisPort;
  passwordHasher: PasswordHasherPort;
  random: RandomPort;
  clock: ClockPort;
  config: AdminApiRuntimeConfig;
  integrations: AdminApiIntegrationPorts;
}
