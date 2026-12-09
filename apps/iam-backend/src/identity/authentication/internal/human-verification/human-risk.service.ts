import type Redis from "ioredis";
import type { HumanVerificationConfig, HumanVerificationContext } from "./human-verification.type";
import { HumanVerificationAction } from "./human-verification-action";

interface HumanRiskServiceDeps {
  redis: Pick<Redis, "get" | "multi" | "scard">;
  readConfig: () => Promise<HumanVerificationConfig>;
}

type Dimension = "subject" | "ip";

const LOOKUP_USERNAMES_DIMENSIONS: Dimension[] = ["ip"];
const LOGIN_FAILURE_DIMENSIONS: Dimension[] = ["subject", "ip"];

function normalizeValue(value: string | undefined): string | null {
  const normalized = value?.trim();
  return normalized || null;
}

function countKey(action: HumanVerificationAction, dimension: Dimension, value: string) {
  let scope = action;
  if (action === HumanVerificationAction.WechatBindingPassword) scope = HumanVerificationAction.PasswordLogin;
  if (action === HumanVerificationAction.WechatBindingSmsVerify) scope = HumanVerificationAction.MobileLogin;
  return `human-risk:${scope}:${dimension}:${value}`;
}

function lookupUsernamesKey(dimension: Dimension, value: string) {
  return `human-risk:${HumanVerificationAction.OpenUserInfoLookup}:usernames:${dimension}:${value}`;
}

function contextEntries(context: HumanVerificationContext, dimensions: Dimension[]) {
  return dimensions.flatMap((dimension) => {
    const value = normalizeValue(context[dimension]);
    return value === null ? [] : [{ dimension, value }];
  });
}

export function createHumanRiskService(deps: HumanRiskServiceDeps) {
  async function getCount(action: HumanVerificationAction, dimension: Dimension, value: string) {
    const count = await deps.redis.get(countKey(action, dimension, value));
    return Number(count ?? 0);
  }

  async function incrementCount(
    action: HumanVerificationAction,
    dimension: Dimension,
    value: string,
    windowSeconds: number,
  ) {
    const key = countKey(action, dimension, value);
    await deps.redis.multi().incr(key).expire(key, windowSeconds).exec();
  }

  async function shouldRequireVerification(
    action: HumanVerificationAction,
    context: HumanVerificationContext,
    config?: HumanVerificationConfig,
  ): Promise<boolean> {
    const policy = config ?? (await deps.readConfig());
    if (!policy.capEnabled) {
      return false;
    }
    if (
      action === HumanVerificationAction.SendSmsCode ||
      action === HumanVerificationAction.WechatBindingSmsSend ||
      action === HumanVerificationAction.PasswordReset
    ) {
      return true;
    }
    if (action === HumanVerificationAction.OpenUserInfoLookup) {
      const entries = contextEntries(context, LOOKUP_USERNAMES_DIMENSIONS);
      const counts = await Promise.all(
        entries.map(async (entry) => deps.redis.scard(lookupUsernamesKey(entry.dimension, entry.value))),
      );
      return counts.some((count) => count >= policy.lookupThreshold);
    }

    const entries = contextEntries(context, LOGIN_FAILURE_DIMENSIONS);
    const counts = await Promise.all(entries.map(async (entry) => getCount(action, entry.dimension, entry.value)));
    return counts.some((count) => count >= policy.loginFailureThreshold);
  }

  async function recordLoginFailure(
    action:
      | HumanVerificationAction.PasswordLogin
      | HumanVerificationAction.MobileLogin
      | HumanVerificationAction.WechatBindingPassword
      | HumanVerificationAction.WechatBindingSmsVerify,
    context: HumanVerificationContext,
  ) {
    const entries = contextEntries(context, LOGIN_FAILURE_DIMENSIONS);
    if (entries.length === 0) return;
    const { windowSeconds } = await deps.readConfig();
    await Promise.all(entries.map((entry) => incrementCount(action, entry.dimension, entry.value, windowSeconds)));
  }

  async function recordOpenUserInfoLookup(username: string, context: HumanVerificationContext) {
    const normalizedUsername = normalizeValue(username);
    if (normalizedUsername === null) {
      return;
    }
    const entries = contextEntries(context, LOOKUP_USERNAMES_DIMENSIONS);
    if (entries.length === 0) return;
    const { windowSeconds } = await deps.readConfig();
    await Promise.all(
      entries.map(async (entry) => {
        const key = lookupUsernamesKey(entry.dimension, entry.value);
        await deps.redis.multi().sadd(key, normalizedUsername).expire(key, windowSeconds).exec();
      }),
    );
  }

  return {
    shouldRequireVerification,
    recordLoginFailure,
    recordOpenUserInfoLookup,
  };
}

export type HumanRiskService = ReturnType<typeof createHumanRiskService>;
