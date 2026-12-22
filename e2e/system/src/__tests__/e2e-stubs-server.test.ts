import { describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readDeliveredSmsCode } from "../runtime/e2e-context.ts";
import { createE2EStubsServer } from "../stubs/e2e-stubs-server.ts";
import { accountBindingMobile, smsBindingMobile, smsSignatureKey } from "../stubs/sms-provider.ts";
import { createWecomAuthorizationCode, wecomCorp, wecomSecret } from "../stubs/wecom-provider.ts";

function signSmsRequest(message: string, mobile = smsBindingMobile) {
  const origin = "SHGAS";
  const timestamp = 1_730_000_000;
  const signature = createHmac("sha256", smsSignatureKey)
    .update(`${timestamp}${origin}${mobile}${message}`)
    .digest("hex");
  return new Request("http://e2e-stubs:8080/test-sms", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mobile, origin, timestamp, message, signature }),
  });
}

describe("e2e-stubs server", () => {
  const token = "stubs-test-token";
  const authHeaders = { authorization: `Bearer ${token}` };

  test("accepts a single form-encoded Logout Token and protects and resets readback", async () => {
    const stubs = createE2EStubsServer({ runId: "run-alpha", token, rpTerminalHtml: "" });
    const receive = "http://e2e-stubs:8080/e2e/oidc/backchannel-logout";
    const url = "http://127.0.0.1:8080/_stubs/backchannel-logouts";
    const read = async () => (await stubs.handleHttp(new Request(url, { headers: authHeaders }))).json();
    const post = (body: string | URLSearchParams) => stubs.handleHttp(new Request(receive, { method: "POST", body }));
    expect((await stubs.handleHttp(new Request(receive))).status).toBe(405);
    expect((await post("logout_token=jwt")).status).toBe(415);
    for (const params of ["", "logout_token=", "logout_token=a&logout_token=b"]) {
      expect((await post(new URLSearchParams(params))).status).toBe(400);
    }
    expect((await post(new URLSearchParams({ logout_token: "a.b.c" }))).status).toBe(200);
    expect((await stubs.handleHttp(new Request(url))).status).toBe(401);
    expect(await read()).toEqual([
      {
        receivedAt: expect.any(String),
        logoutToken: "a.b.c",
        contentType: expect.stringMatching(/^application\/x-www-form-urlencoded/iu),
      },
    ]);
    const reset = new Request("http://127.0.0.1:8080/_stubs/reset", { method: "POST", headers: authHeaders });
    expect((await stubs.handleHttp(reset)).status).toBe(204);
    expect(await read()).toEqual([]);
  });

  test("serves WeCom access token and enforces single-use authorization code exchange until reset", async () => {
    const stubs = createE2EStubsServer({
      runId: "run-alpha",
      token,
      rpTerminalHtml: "<!doctype html><title>E2E RP</title>",
    });

    const tokenRes = await stubs.handleWecom(
      new Request(`https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${wecomCorp}&corpsecret=${wecomSecret}`),
    );
    expect(tokenRes.status).toBe(200);
    const tokenBody = (await tokenRes.json()) as { errcode: number; access_token: string };
    expect(tokenBody.errcode).toBe(0);

    const code = createWecomAuthorizationCode("member-one", "state123", "run-alpha");
    const first = await stubs.handleWecom(
      new Request(
        `https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo?access_token=${tokenBody.access_token}&code=${encodeURIComponent(code)}`,
      ),
    );
    expect(await first.json()).toEqual({ errcode: 0, errmsg: "ok", userid: "member-one" });

    const replay = await stubs.handleWecom(
      new Request(
        `https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo?access_token=${tokenBody.access_token}&code=${encodeURIComponent(code)}`,
      ),
    );
    expect(await replay.json()).toEqual({ errcode: 40029, errmsg: "invalid or consumed authorization code" });

    const wrongOrigin = await stubs.handleWecom(new Request("https://other.example/cgi-bin/gettoken"));
    expect(wrongOrigin.status).toBe(400);

    const resetRes = await stubs.handleHttp(
      new Request("http://127.0.0.1:8080/_stubs/reset", {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ runId: "run-beta" }),
      }),
    );
    expect(resetRes.status).toBe(204);

    const oldRunCode = await stubs.handleWecom(
      new Request(
        `https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo?access_token=${tokenBody.access_token}&code=${encodeURIComponent(code)}`,
      ),
    );
    expect((await oldRunCode.json()).errcode).toBe(40029);

    const nextCode = createWecomAuthorizationCode("member-one", "state123", "run-beta");
    const accepted = await stubs.handleWecom(
      new Request(
        `https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo?access_token=${tokenBody.access_token}&code=${encodeURIComponent(nextCode)}`,
      ),
    );
    expect(await accepted.json()).toEqual({ errcode: 0, errmsg: "ok", userid: "member-one" });
  });

  test("validates signed SMS deliveries in memory, serves authenticated readback, and clears on reset", async () => {
    const stubs = createE2EStubsServer({
      runId: "run-alpha",
      token,
      rpTerminalHtml: "<!doctype html><title>E2E RP</title>",
    });

    const unauthRead = await stubs.handleHttp(new Request("http://127.0.0.1:8080/_stubs/sms"));
    expect(unauthRead.status).toBe(401);

    const readbackUrl = new URL("http://127.0.0.1:8080/_stubs/sms");
    readbackUrl.search = new URLSearchParams({ phoneNumber: smsBindingMobile, purpose: "企业微信扫码绑定" }).toString();
    const initialRead = await stubs.handleHttp(new Request(readbackUrl, { headers: authHeaders }));
    expect(initialRead.status).toBe(200);
    expect(await initialRead.json()).toEqual({ code: null });

    const badSig = await stubs.handleHttp(
      new Request("http://e2e-stubs:8080/test-sms", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mobile: smsBindingMobile,
          origin: "SHGAS",
          timestamp: 1_730_000_000,
          message: "您正在进行短信登录，验证码：004567。请于北京时间 12/02 19:30:00 前使用，请勿向他人透露验证码。",
          signature: "bad",
        }),
      }),
    );
    expect(badSig.status).toBe(400);

    for (const retiredMessage of [
      "验证码：8421",
      "验证码：004567",
      "您正在进行短信登录，验证码：8421。请于北京时间 12/02 19:30:00 前使用，请勿向他人透露验证码。",
    ]) {
      const rejected = await stubs.handleHttp(signSmsRequest(retiredMessage));
      expect(rejected.status).toBe(400);
    }

    const delivered = await stubs.handleHttp(
      signSmsRequest(
        "您正在进行企业微信扫码绑定，验证码：004567。请于北京时间 12/02 19:30:00 前使用，请勿向他人透露验证码。",
      ),
    );
    expect(delivered.status).toBe(200);
    expect(await delivered.json()).toEqual({ resultCode: "0000", resultInfo: "ok", result: "" });

    const loginSms = await stubs.handleHttp(
      signSmsRequest("您正在进行短信登录，验证码：000321。请于北京时间 12/02 19:30:00 前使用，请勿向他人透露验证码。"),
    );
    expect(loginSms.status).toBe(200);
    const bindingSms = await stubs.handleHttp(
      signSmsRequest(
        "您正在进行绑定或更换手机号，验证码：000124。请于北京时间 12/02 19:30:00 前使用，请勿向他人透露验证码。",
        accountBindingMobile,
      ),
    );
    expect(bindingSms.status).toBe(200);
    const fetchStub = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        (url: Parameters<typeof fetch>[0], init?: RequestInit) => stubs.handleHttp(new Request(url, init)),
        { preconnect: fetch.preconnect },
      ),
    );
    try {
      const deliveredCode = await readDeliveredSmsCode(
        { stubsOrigin: "http://127.0.0.1:8080", stubsToken: token },
        { phoneNumber: smsBindingMobile, purpose: "企业微信扫码绑定" },
        { timeoutMs: 100 },
      );
      expect(deliveredCode).toBe("004567");
    } finally {
      fetchStub.mockRestore();
    }

    const unauthReset = await stubs.handleHttp(new Request("http://127.0.0.1:8080/_stubs/reset", { method: "POST" }));
    expect(unauthReset.status).toBe(401);

    const badReset = await stubs.handleHttp(
      new Request("http://127.0.0.1:8080/_stubs/reset", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ runId: "" }),
      }),
    );
    expect(badReset.status).toBe(400);

    const reset = await stubs.handleHttp(
      new Request("http://127.0.0.1:8080/_stubs/reset", { method: "POST", headers: authHeaders }),
    );
    expect(reset.status).toBe(204);

    const readAfterReset = await stubs.handleHttp(new Request(readbackUrl, { headers: authHeaders }));
    expect(await readAfterReset.json()).toEqual({ code: null });
  });

  test("ignores a legacy readback payload and preserves leading zeros on the next delivery", async () => {
    const codes = ["8421", "004567"];
    const fetchStub = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(async () => Response.json({ code: codes.shift() ?? null }), { preconnect: fetch.preconnect }),
    );
    try {
      const code = await readDeliveredSmsCode(
        { stubsOrigin: "http://127.0.0.1:8080", stubsToken: token },
        { phoneNumber: smsBindingMobile, purpose: "短信登录" },
        { timeoutMs: 100, intervalMs: 1 },
      );
      expect(code).toBe("004567");
    } finally {
      fetchStub.mockRestore();
    }
  });

  test("serves RP callback terminal HTML and health probe", async () => {
    const rpHtml = "<!doctype html><title>E2E relying party</title><body>Protocol navigation received.</body>";
    const stubs = createE2EStubsServer({ runId: "run-alpha", token, rpTerminalHtml: rpHtml });

    const health = await stubs.handleHttp(new Request("http://127.0.0.1:8080/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });

    const rpGet = await stubs.handleHttp(new Request("http://e2e-stubs:8080/portal/e2e-rp.html?code=abc"));
    expect(rpGet.status).toBe(200);
    expect(rpGet.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await rpGet.text()).toBe(rpHtml);

    const rpHead = await stubs.handleHttp(new Request("http://e2e-stubs:8080/portal/e2e-rp.html", { method: "HEAD" }));
    expect(rpHead.status).toBe(200);
    expect(await rpHead.text()).toBe("");
  });
});
