import { expect, mock, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import { createSmsTransport, SmsGatewayHttpError } from "../index";

const url = "https://sms.example.test/send";
const mobile = "13800000000";
const message = "测试消息";
const options = { clock: { now: () => 1_700_000_000_987 }, config: { smsUrl: url, signatureKey: "test-key" } };

test("a non-2xx gateway response rejects and releases the response body", async () => {
  const cancel = mock(() => {});
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"resultCode":"0000"}'));
    },
    cancel,
  });
  const sms = createSmsTransport({ ...options, fetch: async () => new Response(body, { status: 503 }) });

  const error = await captureRejection(sms.sendMessage(mobile, message));
  expect(error).toBeInstanceOf(SmsGatewayHttpError);
  expect(error).toMatchObject({ status: 503 });
  expect(cancel).toHaveBeenCalledTimes(1);
});

test("does not send a request whose signal is already aborted", async () => {
  const aborted = new Error("Cancelled");
  const fetch = mock(async () => new Response());
  const sms = createSmsTransport({ ...options, fetch });

  const error = await captureRejection(sms.sendMessage(mobile, message, AbortSignal.abort(aborted)));
  expect(error).toBe(aborted);
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  [undefined, "SHGAS", "42b752bdde3877c503fa34b7572a825cf8fb2035f52b7b24ca7651e69f17b725"],
  ["TENANT", "TENANT", "5bee65b2af16668702def7391d47907dad6252073fbd2b475c47da47184fe887"],
])("signs and posts the gateway request with origin override %s", async (origin, expectedOrigin, signature) => {
  const gatewayResponse = Response.json({ resultCode: "0000", resultInfo: "ok", result: "" });
  const sms = createSmsTransport({
    ...options,
    config: { ...options.config, origin },
    fetch: async (requestUrl, init) => {
      expect(requestUrl).toBe(url);
      expect(init.method).toBe("POST");
      expect(init.headers).toEqual({ "Content-Type": "application/json", Accept: "application/json" });
      expect(JSON.parse(String(init.body))).toEqual({
        mobile,
        message,
        timestamp: 1_700_000_000,
        origin: expectedOrigin,
        signature,
      });
      return gatewayResponse;
    },
  });

  const response = await sms.sendMessage(mobile, message);
  expect(response).toBe(gatewayResponse);
});

test("propagates a network failure without retrying a send with an unknown outcome", async () => {
  const unreachable = new TypeError("Network failure");
  let sends = 0;
  const sms = createSmsTransport({
    ...options,
    fetch: async () => {
      sends++;
      throw unreachable;
    },
  });

  const error = await captureRejection(sms.sendMessage(mobile, message));

  expect(error).toBe(unreachable);
  expect(sends).toBe(1);
});
