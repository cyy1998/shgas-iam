import { z } from "zod";
import { CustomSsoStateUnavailableError } from "../authorization.error";

export { CustomSsoStateUnavailableError } from "../authorization.error";

export interface CustomSsoStateRedis {
  eval: (script: string, keyCount: number, ...args: string[]) => Promise<unknown>;
}

export function createCustomSsoStateRedis(redis: CustomSsoStateRedis, namespace: string) {
  const prefix = `${z
    .string()
    .regex(/^[\w:-]+$/u)
    .parse(namespace)}:custom-sso:v1:`;
  async function execute(script: string, keys: string | readonly string[], ...args: string[]) {
    const keyList = typeof keys === "string" ? [keys] : keys;
    try {
      return await redis.eval(script, keyList.length, ...keyList, ...args);
    } catch {
      throw new CustomSsoStateUnavailableError();
    }
  }
  return { prefix, execute };
}
