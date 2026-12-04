import type { PublishedUserLoginProfile } from "@backend/directory/domain/user";
import { normalizeRegisteredIdentifier } from "@backend/directory/domain/user";
import type { AuditLogWriterPort } from "@backend/surfaces/auth/services/audit/audit.context";
import { buildWechatLoginSuccessAudit } from "@backend/surfaces/auth/services/audit/events/auth.audit";
import { toSessionOrigin } from "@backend/surfaces/auth/services/session/session-origin";
import { z } from "zod";
import { LoginFailedError } from "../login.error";
import type { LoginPrincipalSessionPort } from "../login.port";
import type { LoginWithWechatInput, LoginWithWechatOptions, WechatLoginUser } from "./login-with-wechat.type";

export interface LoginWithWechatDeps {
  auditLogWriter: AuditLogWriterPort;
  cache: {
    del: (key: string) => Promise<unknown>;
    get: (key: string) => Promise<string | null>;
    set: (key: string, value: string, mode: "EX", ttlSeconds: number) => Promise<unknown>;
  };
  delay: {
    wait: (milliseconds: number) => Promise<void>;
  };
  principalSessions: LoginPrincipalSessionPort;
  users: {
    getActiveUserByWxId: (wxId: string) => Promise<WechatLoginUser | null>;
    getLoginProfileById: (userId: number) => Promise<PublishedUserLoginProfile>;
  };
  wechat: {
    getWxUserId: (code: string) => Promise<string>;
  };
}

const CachedWechatLoginUserSchema = z.object({
  userId: z.number().int().positive(),
  wxId: z.string().trim().min(1).max(255),
});

function readCachedWechatLoginUser(value: string) {
  try {
    return CachedWechatLoginUserSchema.safeParse(JSON.parse(value));
  } catch {
    return null;
  }
}

export function createLoginWithWechatUseCase(deps: LoginWithWechatDeps) {
  async function retry(
    code: string,
    requestContext: LoginWithWechatOptions["requestContext"],
    retryTimes: number = 0,
    maxTimes: number = 5,
  ): Promise<{
    token: string;
    remainingSeconds?: number;
    isMobileSet: boolean;
  }> {
    if (retryTimes > maxTimes) {
      await deps.cache.del(`wx-code:${code}`);
      throw new LoginFailedError("微信登录超时");
    }
    await deps.delay.wait(200);
    const codeCache = await deps.cache.get(`wx-code:${code}`);
    if (codeCache === null) {
      throw new LoginFailedError("微信登录超时");
    }
    if (codeCache === "Processing") {
      return retry(code, requestContext, retryTimes + 1, maxTimes);
    }
    const cached = readCachedWechatLoginUser(codeCache);
    if (!cached?.success) throw new LoginFailedError("微信登录超时");
    const { userId, wxId } = cached.data;
    const liveUser = await deps.users.getActiveUserByWxId(wxId);
    if (liveUser?.id !== userId) {
      throw new LoginFailedError("用户不存在");
    }
    const loginProfile = await deps.users.getLoginProfileById(liveUser.id);
    const { token, remainingSeconds } = await deps.principalSessions.createPrincipalSession(
      liveUser.subjectIdentifier,
      {
        amr: ["wechat"],
        origin: toSessionOrigin(requestContext),
      },
    );
    return {
      token,
      ...(remainingSeconds === undefined ? {} : { remainingSeconds }),
      isMobileSet: loginProfile.mobile !== null,
    };
  }

  async function execute(input: LoginWithWechatInput, options: LoginWithWechatOptions = {}) {
    const codeCached = await deps.cache.get(`wx-code:${input.code}`);
    if (codeCached !== null) {
      return retry(input.code, options.requestContext);
    }
    await deps.cache.set(`wx-code:${input.code}`, "Processing", "EX", 600);
    const wxId = normalizeRegisteredIdentifier(await deps.wechat.getWxUserId(input.code));
    if (wxId === null) throw new LoginFailedError("用户不存在");
    const liveUser = await deps.users.getActiveUserByWxId(wxId);
    if (liveUser === null) {
      throw new LoginFailedError("用户不存在");
    }
    const loginProfile = await deps.users.getLoginProfileById(liveUser.id);
    const { token, remainingSeconds } = await deps.principalSessions.createPrincipalSession(
      liveUser.subjectIdentifier,
      {
        amr: ["wechat"],
        origin: toSessionOrigin(options.requestContext),
      },
    );
    await deps.auditLogWriter.recordAuditLog({
      ...options.requestContext,
      ...buildWechatLoginSuccessAudit({ ...loginProfile, id: liveUser.id }),
    });
    await deps.cache.set(`wx-code:${input.code}`, JSON.stringify({ userId: liveUser.id, wxId }), "EX", 600);
    return {
      token,
      ...(remainingSeconds === undefined ? {} : { remainingSeconds }),
      isMobileSet: loginProfile.mobile !== null,
    };
  }

  return { execute };
}

export type LoginWithWechatUseCase = ReturnType<typeof createLoginWithWechatUseCase>;
