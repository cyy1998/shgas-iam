import { createHash } from "node:crypto";
import { z } from "zod";
import { type WechatQrIdentity, wechatOpenIdSchema } from "../wechat-qr/wechat-qr-identity.type";

const tokenResponse = z.object({
  errcode: z.literal(0),
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});
const memberResponse = z.object({ errcode: z.literal(0), userid: z.string().trim().min(1).max(255) });
const externalIdentityResponse = z.object({
  errcode: z.literal(0),
  userid: z.never().optional(),
  openid: wechatOpenIdSchema,
});

interface WechatTokenCache {
  get(key: string): Promise<string | null>;
  set(key: string, token: string, expiry: "EX", ttlSeconds: number): Promise<unknown>;
}

export interface CreateWechatClientDeps {
  redis: WechatTokenCache;
  config: {
    corpId: string;
    corpSecret: string;
    apiBaseUrl?: string;
    timeoutMs?: number;
  };
  fetch?: typeof fetch;
}

export function createWechatClient(deps: CreateWechatClientDeps) {
  const fetchFn = deps.fetch ?? fetch;
  const { corpId, corpSecret, apiBaseUrl = "https://qyapi.weixin.qq.com", timeoutMs = 8_000 } = deps.config;
  const baseUrl = new URL(apiBaseUrl);
  if (!baseUrl.pathname.endsWith("/")) baseUrl.pathname += "/";
  const credentialDigest = createHash("sha256")
    .update(JSON.stringify([corpId, corpSecret, baseUrl.origin, baseUrl.pathname]))
    .digest("hex");
  const cacheKey = `wechat:app-access-token:${credentialDigest}`;

  async function getJson(path: string, parameters: Record<string, string>): Promise<unknown> {
    const url = new URL(path, baseUrl);
    url.search = new URLSearchParams(parameters).toString();
    try {
      const response = await fetchFn(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error();
      return await response.json();
    } catch {
      // The URL contains provider credentials. Never propagate transport error details.
      throw new Error("WeChat provider request failed");
    }
  }

  async function getWxAccessToken() {
    const cachedToken = await deps.redis.get(cacheKey);
    if (cachedToken !== null) return cachedToken;
    const token = tokenResponse.safeParse(
      await getJson("cgi-bin/gettoken", { corpid: corpId, corpsecret: corpSecret }),
    );
    if (!token.success) throw new Error("WeChat application credential unavailable");
    const { access_token, expires_in } = token.data;
    // Cache for at most an hour and expire before the provider's deadline.
    if (expires_in > 60) await deps.redis.set(cacheKey, access_token, "EX", Math.min(3600, expires_in - 60));
    return access_token;
  }

  async function getIdentityResponse(code: string) {
    const accessToken = await getWxAccessToken();
    return await getJson("cgi-bin/auth/getuserinfo", { access_token: accessToken, code });
  }

  async function getWxUserId(code: string) {
    const member = memberResponse.safeParse(await getIdentityResponse(code));
    if (!member.success) throw new Error("WeChat member identity unavailable");
    return member.data.userid;
  }

  async function getQrIdentity(code: string): Promise<WechatQrIdentity> {
    const response = await getIdentityResponse(code);
    const member = memberResponse.safeParse(response);
    if (member.success) return { kind: "member", wxId: member.data.userid };
    const external = externalIdentityResponse.safeParse(response);
    if (external.success) return { kind: "external", corpId, openId: external.data.openid };
    throw new Error("WeChat QR identity unavailable");
  }

  return { getWxAccessToken, getWxUserId, getQrIdentity };
}

export type WechatClient = ReturnType<typeof createWechatClient>;
