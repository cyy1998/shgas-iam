import { expect, mock, spyOn, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import { createWechatClient } from "../wechat-qr";

function createIdentityClient(response: unknown) {
  const fetchFn = mock(async () => Response.json(response));
  const client = createWechatClient({
    config: { corpId: "issuing-corp", corpSecret: "test-secret" },
    redis: { get: async () => "cached", set: mock() },
    fetch: Object.assign(fetchFn, { preconnect() {} }),
  });
  return { client, fetchFn };
}

test("the same provider exchange supports a QR OpenID without expanding the legacy member lookup", async () => {
  const { client, fetchFn } = createIdentityClient({
    errcode: 0,
    openid: "Case-Sensitive-OpenId",
    corpId: "ignored-provider-property",
  });
  const [qr, legacy] = await Promise.allSettled([
    client.getQrIdentity("new-qr-code"),
    client.getWxUserId("legacy-code"),
  ]);
  expect(qr).toEqual({
    status: "fulfilled",
    value: { kind: "external", corpId: "issuing-corp", openId: "Case-Sensitive-OpenId" },
  });
  expect(legacy).toMatchObject({ status: "rejected", reason: { message: "WeChat member identity unavailable" } });
  expect(fetchFn).toHaveBeenCalledTimes(2);
});

test("a verified member ID takes priority over any external ID in the response", async () => {
  const { client } = createIdentityClient({ errcode: 0, userid: " Member-ID ", openid: "unexpected" });
  expect(await client.getQrIdentity("code")).toEqual({ kind: "member", wxId: "Member-ID" });
  expect(await client.getWxUserId("code")).toBe("Member-ID");
});

test.each([
  { errcode: 40029, openid: "will-not-authenticate" },
  { errcode: 0, openid: "雪".repeat(22) },
  { errcode: 0, userid: "", openid: "ambiguous" },
])("QR rejects invalid provider identity data %#", async (response) => {
  const { client } = createIdentityClient(response);
  const [identity] = await Promise.allSettled([client.getQrIdentity("code")]);
  expect(identity).toMatchObject({ status: "rejected", reason: { message: "WeChat QR identity unavailable" } });
});

test("fetches endpoint-specific tokens and identities through the configured API base", async () => {
  const tokens = new Map<string, string>();
  const redis = {
    get: async (key: string) => tokens.get(key) ?? null,
    set: async (key: string, token: string): Promise<"OK"> => {
      tokens.set(key, token);
      return "OK";
    },
  };
  const fetchFn = mock(async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith("/gettoken")) {
      return Response.json({ errcode: 0, access_token: url.pathname, expires_in: 7200 });
    }
    return Response.json({ errcode: 0, userid: "member" });
  });
  const createClient = (apiBaseUrl: string) =>
    createWechatClient({
      config: { corpId: "corp", corpSecret: "secret", apiBaseUrl },
      redis,
      fetch: Object.assign(fetchFn, { preconnect() {} }),
    });

  expect(await createClient("http://wechat-gateway/team-a").getWxUserId("auth-code")).toBe("member");
  expect(await createClient("http://wechat-gateway/team-b/").getWxUserId("auth-code")).toBe("member");
  expect(fetchFn.mock.calls.map(([url]) => String(url))).toEqual([
    "http://wechat-gateway/team-a/cgi-bin/gettoken?corpid=corp&corpsecret=secret",
    "http://wechat-gateway/team-a/cgi-bin/auth/getuserinfo?access_token=%2Fteam-a%2Fcgi-bin%2Fgettoken&code=auth-code",
    "http://wechat-gateway/team-b/cgi-bin/gettoken?corpid=corp&corpsecret=secret",
    "http://wechat-gateway/team-b/cgi-bin/auth/getuserinfo?access_token=%2Fteam-b%2Fcgi-bin%2Fgettoken&code=auth-code",
  ]);
});

test("uses the configured timeout when requesting a WeChat identity", async () => {
  const signal = AbortSignal.abort(new DOMException("Provider timeout", "TimeoutError"));
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(signal);
  const fetchFn = mock(async (_input: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return Response.json({ errcode: 0, userid: "member" });
  });
  const client = createWechatClient({
    config: { corpId: "corp", corpSecret: "secret", timeoutMs: 71 },
    redis: { get: async () => "cached", set: mock() },
    fetch: Object.assign(fetchFn, { preconnect() {} }),
  });

  try {
    const error = await captureRejection(client.getWxUserId("auth-code"));
    expect(error).toMatchObject({ message: "WeChat provider request failed" });
    expect(timeout).toHaveBeenCalledWith(71);
  } finally {
    timeout.mockRestore();
  }
});
