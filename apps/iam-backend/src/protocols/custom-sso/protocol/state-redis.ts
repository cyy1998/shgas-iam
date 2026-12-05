import { RETRYABLE_SERVICE_UNAVAILABLE } from "@iam/contracts-core";
import { z } from "zod";

export interface CustomSsoStateRedis {
  eval: (script: string, keyCount: number, ...args: string[]) => Promise<unknown>;
}

export class CustomSsoStateUnavailableError extends Error {
  readonly retryability = RETRYABLE_SERVICE_UNAVAILABLE;
  constructor(readonly outcome: "unknown" | "corrupt" = "unknown") {
    super("Custom SSO state unavailable");
  }
}

export function createCustomSsoStateRedis(redis: CustomSsoStateRedis, namespace: string) {
  const prefix = `${z
    .string()
    .regex(/^[\w:-]+$/u)
    .parse(namespace)}:custom-sso:v1:`;
  async function execute(script: string, key: string, ...args: string[]) {
    try {
      return await redis.eval(script, 1, key, ...args);
    } catch {
      throw new CustomSsoStateUnavailableError();
    }
  }
  return { prefix, execute };
}
