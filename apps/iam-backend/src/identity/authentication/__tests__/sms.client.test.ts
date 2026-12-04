import { expect, mock, spyOn, test } from "bun:test";
import { createSmsClient } from "../sms-challenge";

const phone = "13800000000";
const message = "验证码：004217";

function fixture(fetchMessage: (init?: RequestInit) => Promise<Response>) {
  return createSmsClient({
    clock: { now: () => 0 },
    config: { smsUrl: "https://sms.example.test", signatureKey: "test" },
    fetch: Object.assign((_input: string | URL | Request, init?: RequestInit) => fetchMessage(init), {
      preconnect() {},
    }),
  });
}

test("verification delivery forwards the supplied text and requires gateway business success", async () => {
  const fetchMessage = mock(async () => Response.json({ resultCode: "1234", resultInfo: "rejected", result: "" }));
  const delivered = await fixture(fetchMessage).sendVerificationMessage(phone, message);
  expect(delivered).toBe(false);
  expect(fetchMessage).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining(message) }));
});

test("verification delivery aborts a stalled response body at the 10 second deadline", async () => {
  const controller = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  const reading = Promise.withResolvers<void>();
  const fetchMessage = mock(
    async () =>
      new Response(
        new ReadableStream({
          pull() {
            reading.resolve();
            return new Promise<void>(() => {});
          },
        }),
      ),
  );
  try {
    const pending = fixture(fetchMessage).sendVerificationMessage(phone, message);
    const result = Promise.allSettled([pending]);
    await reading.promise;
    controller.abort(new DOMException("SMS timeout", "TimeoutError"));
    const [settled] = await result;
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(settled).toMatchObject({ status: "rejected", reason: { name: "TimeoutError" } });
    expect(fetchMessage).toHaveBeenCalledTimes(1);
  } finally {
    timeout.mockRestore();
  }
});
