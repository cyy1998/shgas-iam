import type { WechatQrRequest, WechatQrStatus } from "@iam/contracts-auth";
import { expect, it, vi } from "vitest";
import { parseLoginContinuation } from "../login-continuation";
import { createLoginEntryController } from "../login-entry-controller";
import { HumanVerificationCancelled, ServiceError } from "../service-error";
import {
  createWechatQrController,
  getWechatQrStatusText,
  type WechatQrEffectsPort,
  type WechatQrTransport,
} from "../wechat-qr-controller";

const handle = "a".repeat(43);
const resumeUrl = `/oidc/resume?oidcReturn=${handle}`;
const password = { username: " zhangsan ", password: " secret " };
const sms = { phoneNumber: "13800005558", code: "004567" };

function scan(requestId = "b".repeat(48)): WechatQrRequest {
  return { decision: "scan", requestId, expiresAt: 300_000, mobileUrl: `https://wecom.example.test/scan/${requestId}` };
}

function settle() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function fixture() {
  const streams: Array<{ id: string; emit: (status: WechatQrStatus) => void; close: ReturnType<typeof vi.fn> }> = [];
  const transport = {
    start: vi.fn<WechatQrTransport["start"]>().mockResolvedValue(scan()),
    complete: vi.fn<WechatQrTransport["complete"]>().mockResolvedValue({ decision: "pending" }),
    bindPassword: vi.fn<WechatQrTransport["bindPassword"]>().mockResolvedValue({ decision: "pending" }),
    bindSms: vi.fn<WechatQrTransport["bindSms"]>().mockResolvedValue({ decision: "pending" }),
    sendSms: vi.fn<WechatQrTransport["sendSms"]>().mockResolvedValue({ decision: "sent", retryAfterSeconds: 37 }),
    subscribe: vi.fn<WechatQrTransport["subscribe"]>((id, emit) => {
      const close = vi.fn();
      streams.push({ id, emit, close });
      return close;
    }),
  } satisfies WechatQrTransport;
  const verifyAttempt = vi.fn();
  const effects = {
    async verifyHuman(action, operation) {
      verifyAttempt(action, operation);
      return operation();
    },
    cancelHumanVerification: vi.fn(),
    isSmsCounting: vi.fn(() => false),
    startSmsCountdown: vi.fn(),
    restoreSmsCountdown: vi.fn(),
  } satisfies WechatQrEffectsPort;
  const replace = vi.fn();
  const entry = createLoginEntryController(parseLoginContinuation(`?oidcReturn=${handle}`), {
    checkGuard: async () => ({ status: "login", verified: true, application: null, reauth: false }),
    fetchCapabilities: async () => ({ wechatQrEnabled: true }),
    scheduleTimeout: () => () => {},
    replaceLocation: replace,
  });
  entry.start();
  const { submission } = entry;
  const qr = createWechatQrController(transport, effects, submission);
  qr.connect();

  function text() {
    const { state } = qr.getSnapshot();
    const submitting = submission.isSubmitting();
    return getWechatQrStatusText(state, submitting);
  }

  return { qr, transport, effects, verifyAttempt, streams, submission, replace, text };
}

async function openQr(status?: WechatQrStatus) {
  const f = fixture();
  f.qr.setActive(true);
  await settle();
  if (status) f.streams[0].emit(status);
  return f;
}

it("starts once on activation after an external submission releases the page", async () => {
  const { qr, transport, submission, streams, text } = fixture();
  const pending = Promise.withResolvers<void>();
  const external = submission.run(() => pending.promise);
  qr.setActive(true);
  expect(transport.start).not.toHaveBeenCalled();

  pending.resolve();
  await external;
  expect(text()).toBe("正在生成二维码");
  await settle();
  expect(text()).toBe("等待手机确认");
  qr.setActive(true);
  qr.setActive(false);
  qr.setActive(true);
  expect(transport.start).toHaveBeenCalledOnce();
  expect(streams[0].id).toBe(scan().requestId);
  expect(streams[0].close).not.toHaveBeenCalled();
});

it("requires manual generation after a failed start or restart and ignores callbacks from the replaced stream", async () => {
  const { qr, transport, streams, text } = fixture();
  transport.start.mockRejectedValueOnce(new TypeError("offline"));
  qr.setActive(true);
  await settle();
  expect(text()).toBe("无法生成二维码，请重试");
  expect(transport.start).toHaveBeenCalledOnce();

  await qr.start();
  expect(text()).toBe("等待手机确认");
  streams[0].emit("restart");
  expect(streams[0].close).toHaveBeenCalledOnce();
  streams[0].emit("confirmed");
  await settle();
  expect(text()).toBe("请重新扫码");
  expect(transport.start).toHaveBeenCalledTimes(2);

  const restarting = Promise.withResolvers<WechatQrRequest>();
  transport.start.mockReturnValueOnce(restarting.promise);
  const regenerate = qr.start();
  streams[0].emit("binding_required");
  expect(text()).toBe("正在生成二维码");
  restarting.reject(new TypeError("still offline"));
  await regenerate;
  streams[0].emit("waiting");
  expect(text()).toBe("无法生成二维码，请重试");
  expect(transport.complete).not.toHaveBeenCalled();

  qr.dispose();
  streams[0].emit("consumed");
  expect(text()).toBe("");
});

it("aborts an unfinished start and remounts even if the old transport settles late", async () => {
  const { qr, transport, streams, text, replace } = fixture();
  const first = Promise.withResolvers<{ decision: "continue" }>();
  transport.start.mockReturnValueOnce(first.promise);
  qr.setActive(true);
  const signal = transport.start.mock.calls[0][0];
  qr.dispose();
  expect(signal.aborted).toBe(true);

  qr.connect();
  qr.setActive(true);
  await settle();
  expect(transport.start).toHaveBeenCalledTimes(2);
  expect(streams).toHaveLength(1);
  first.resolve({ decision: "continue" });
  await settle();
  expect(text()).toBe("等待手机确认");
  expect(replace).not.toHaveBeenCalled();
  qr.dispose();

  expect(streams[0].close).toHaveBeenCalledExactlyOnceWith();
  streams[0].emit("confirmed");
  expect(transport.complete).not.toHaveBeenCalled();
});

it("resumes an existing session without creating an event stream", async () => {
  const { qr, transport, streams, replace, submission } = fixture();
  transport.start.mockResolvedValueOnce({ decision: "continue" });
  qr.setActive(true);
  await settle();

  expect(streams).toHaveLength(0);
  expect(replace).toHaveBeenCalledExactlyOnceWith(resumeUrl);
  expect(submission.isSubmitting()).toBe(true);
});

it("aborts a pending start when hidden, releases the page lock immediately, and starts fresh on returning", async () => {
  const { qr, transport, effects, streams, submission, replace, text } = fixture();
  const first = Promise.withResolvers<{ decision: "continue" }>();
  transport.start.mockReturnValueOnce(first.promise);
  qr.setActive(true);
  const signal = transport.start.mock.calls[0][0];
  expect(submission.isSubmitting()).toBe(true);

  qr.setActive(false);
  await settle();
  expect(signal.aborted).toBe(true);
  expect(effects.cancelHumanVerification).toHaveBeenCalledOnce();
  expect(submission.isSubmitting()).toBe(false);
  expect(text()).toBe("");

  qr.setActive(true);
  await settle();
  expect(streams).toHaveLength(1);
  expect(transport.start).toHaveBeenCalledTimes(2);

  first.resolve({ decision: "continue" });
  await settle();
  expect(replace).not.toHaveBeenCalled();
  expect(text()).toBe("等待手机确认");
});

it("waits for visibility and the page lock before completing a confirmed then consumed scan once", async () => {
  const { qr, streams, submission, transport, text } = await openQr();
  const first = streams[0];
  qr.setActive(false);
  first.emit("confirmed");
  expect(first.close).not.toHaveBeenCalled();
  const pending = Promise.withResolvers<void>();
  const external = submission.run(() => pending.promise);
  qr.setActive(true);
  first.emit("consumed");
  expect(first.close).toHaveBeenCalledOnce();
  expect(transport.complete).not.toHaveBeenCalled();

  pending.resolve();
  await external;
  await settle();
  first.emit("restart");
  first.emit("consumed");
  expect(transport.complete).toHaveBeenCalledExactlyOnceWith(scan().requestId);
  expect(text()).toBe("正在检查登录状态");
});

it("does not duplicate completion when consumed arrives during the confirmed completion", async () => {
  const { streams, transport, replace } = await openQr();
  const pending = Promise.withResolvers<{ decision: "pending" }>();
  transport.complete.mockReturnValueOnce(pending.promise);
  streams[0].emit("confirmed");
  streams[0].emit("consumed");
  pending.resolve({ decision: "pending" });
  await settle();

  expect(transport.complete).toHaveBeenCalledExactlyOnceWith(scan().requestId);
  expect(replace).not.toHaveBeenCalled();
});

it("retries a lost completion response exactly once without re-POSTing after consumed", async () => {
  const { transport, streams, replace, text } = await openQr();
  transport.complete
    .mockRejectedValueOnce(new TypeError("connection lost"))
    .mockRejectedValueOnce(new TypeError("offline"));
  streams[0].emit("confirmed");
  await settle();
  expect(text()).toBe("暂时无法完成扫码登录，请重试");
  streams[0].emit("consumed");
  await settle();

  expect(transport.complete.mock.calls).toEqual([[scan().requestId], [scan().requestId]]);
  expect(replace).not.toHaveBeenCalled();
});

it("shows a service rejection and retries only when requested, clearing the feedback before the request settles", async () => {
  const { qr, transport, streams, replace, text } = await openQr();
  const retry = Promise.withResolvers<{ decision: "restart" }>();
  transport.complete.mockRejectedValueOnce(new ServiceError("账号不可用", 401)).mockReturnValueOnce(retry.promise);
  streams[0].emit("confirmed");
  await settle();
  streams[0].emit("confirmed");
  expect(text()).toBe("账号不可用");
  expect(transport.complete).toHaveBeenCalledOnce();

  const running = qr.retryCompletion();
  expect(qr.getSnapshot().state).toMatchObject({ kind: "scan", completion: "attempted" });
  expect(text()).toBe("正在完成扫码登录");
  retry.resolve({ decision: "restart" });
  await running;

  expect(text()).toBe("请重新扫码");
  expect(streams[0].close).toHaveBeenCalledOnce();
  expect(transport.complete).toHaveBeenCalledTimes(2);
  expect(replace).not.toHaveBeenCalled();
});

it.each(["continue", "offline"] as const)(
  "discards a completion with %s while hidden and resets completion so returning does not wedge",
  async (outcome) => {
    const { qr, transport, streams, replace, text } = await openQr();
    const pending = Promise.withResolvers<{ decision: "continue" }>();
    transport.complete.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ decision: "continue" });
    streams[0].emit("confirmed");
    qr.setActive(false);
    if (outcome === "continue") pending.resolve({ decision: "continue" });
    else pending.reject(new TypeError("offline"));
    await settle();

    expect(text()).toBe("手机已确认");
    expect(replace).not.toHaveBeenCalled();
    expect(transport.complete).toHaveBeenCalledOnce();
    expect(qr.getSnapshot().state).toMatchObject({ kind: "scan", completion: "unattempted" });

    qr.setActive(true);
    await settle();
    expect(transport.complete).toHaveBeenCalledTimes(2);
    expect(replace).toHaveBeenCalledExactlyOnceWith(resumeUrl);
  },
);

it.each(["pending", "continue", "restart"] as const)(
  "recovers an uncertain password binding as %s without resubmitting it",
  async (decision) => {
    const { qr, transport, streams, verifyAttempt, replace, text } = await openQr("binding_required");
    transport.bindPassword.mockRejectedValueOnce(new TypeError("connection lost"));
    transport.complete.mockResolvedValueOnce({ decision });
    await qr.bindPassword(password);

    expect(verifyAttempt).toHaveBeenCalledExactlyOnceWith("wechatBindingPassword", expect.any(Function));
    expect(transport.bindPassword).toHaveBeenCalledExactlyOnceWith(scan().requestId, {
      username: "zhangsan",
      password: password.password,
      capToken: undefined,
      imageCaptchaProof: undefined,
    });
    expect(transport.complete).toHaveBeenCalledExactlyOnceWith(scan().requestId);
    if (decision === "pending") {
      expect(qr.getSnapshot().state).toMatchObject({ binding: { error: "暂时无法确认绑定结果，请重试" } });
    } else if (decision === "restart") {
      expect(text()).toBe("请重新扫码");
      expect(streams[0].close).toHaveBeenCalledOnce();
      streams[0].emit("confirmed");
      expect(transport.complete).toHaveBeenCalledOnce();
    }
    expect(replace.mock.calls).toEqual(decision === "continue" ? [[resumeUrl]] : []);
  },
);

it("keeps a pending binding open for a later confirmation by the original browser", async () => {
  const { qr, transport, streams, replace, text } = await openQr("binding_required");
  await qr.bindPassword(password);
  expect(text()).toBe("请验证并绑定企业微信");
  expect(replace).not.toHaveBeenCalled();
  expect(transport.complete).not.toHaveBeenCalled();

  transport.complete.mockResolvedValueOnce({ decision: "continue" });
  streams[0].emit("confirmed");
  await settle();
  expect(transport.complete).toHaveBeenCalledExactlyOnceWith(scan().requestId);
  expect(replace).toHaveBeenCalledExactlyOnceWith(resumeUrl);
});

it.each(["complete", "bindPassword"] as const)("ignores %s resolving after a scan restart", async (operation) => {
  const { qr, streams, transport, replace, text } = await openQr();
  const pending = Promise.withResolvers<{ decision: "continue" }>();
  transport[operation].mockReturnValueOnce(pending.promise);
  if (operation === "complete") streams[0].emit("confirmed");
  else {
    streams[0].emit("binding_required");
    void qr.bindPassword(password);
  }
  expect(transport[operation]).toHaveBeenCalledOnce();
  streams[0].emit("restart");
  pending.resolve({ decision: "continue" });
  await settle();
  expect(text()).toBe("请重新扫码");
  expect(replace).not.toHaveBeenCalled();
  expect(transport.start).toHaveBeenCalledOnce();
});

it("does not request completion when binding continues while the stream reports consumed", async () => {
  const { qr, transport, streams, replace } = await openQr("binding_required");
  const pending = Promise.withResolvers<{ decision: "continue" }>();
  transport.bindSms.mockReturnValueOnce(pending.promise);
  const binding = qr.bindSms(sms);
  streams[0].emit("consumed");
  pending.resolve({ decision: "continue" });
  await binding;

  expect(transport.bindSms).toHaveBeenCalledExactlyOnceWith(scan().requestId, {
    ...sms,
    capToken: undefined,
    imageCaptchaProof: undefined,
  });
  expect(transport.complete).not.toHaveBeenCalled();
  expect(replace).toHaveBeenCalledExactlyOnceWith(resumeUrl);
});

it("cancels human verification when leaving binding and swallows a cancellation without fetching recovery", async () => {
  const { qr, transport, streams, effects, verifyAttempt } = await openQr("binding_required");
  verifyAttempt.mockImplementationOnce(() => {
    throw new HumanVerificationCancelled();
  });
  await qr.bindPassword(password);
  expect(qr.getSnapshot().state).toMatchObject({ binding: { error: undefined } });
  expect(transport.bindPassword).not.toHaveBeenCalled();
  expect(transport.complete).not.toHaveBeenCalled();

  streams[0].emit("waiting");
  expect(effects.cancelHumanVerification).toHaveBeenCalledOnce();
});

it("clears binding errors when editing or switching verification methods", async () => {
  const { qr, transport, effects } = await openQr("binding_required");
  const rejection = new ServiceError("账号不可用", 401);
  transport.bindPassword.mockRejectedValue(rejection);
  await qr.bindPassword(password);
  expect(qr.getSnapshot().state).toMatchObject({ binding: { method: "password", error: rejection.message } });

  qr.clearBindingFeedback();
  expect(qr.getSnapshot().state).toMatchObject({ binding: { method: "password", error: undefined } });

  await qr.bindPassword(password);
  qr.switchBindingMethod();
  const switched = qr.getSnapshot().state;
  expect(switched).toMatchObject({ binding: { method: "sms" } });
  expect(switched).not.toMatchObject({ binding: { error: expect.any(String) } });
  expect(effects.cancelHumanVerification).toHaveBeenCalledTimes(2);
  expect(transport.complete).not.toHaveBeenCalled();
});

it.each(["continue", "pending"] as const)("discards %s binding feedback while hidden", async (decision) => {
  const { qr, transport, replace, effects } = await openQr("binding_required");
  const outcome = Promise.withResolvers<{ decision: typeof decision }>();
  if (decision === "pending") {
    transport.bindPassword.mockRejectedValueOnce(new TypeError("connection lost"));
    transport.complete.mockReturnValueOnce(outcome.promise);
  } else {
    transport.bindPassword.mockReturnValueOnce(outcome.promise);
  }
  const binding = qr.bindPassword(password);
  await settle();
  qr.setActive(false);
  outcome.resolve({ decision });
  await binding;

  expect(effects.cancelHumanVerification).toHaveBeenCalledOnce();
  expect(qr.getSnapshot().state).toMatchObject({ status: "binding_required", binding: { error: undefined } });
  expect(replace).not.toHaveBeenCalled();
});

it.each(["sent", "rejected", "restart"] as const)(
  "applies cooldown and restart state for a %s SMS response while hidden, suppressing invisible errors",
  async (outcome) => {
    const { qr, transport, effects, text } = await openQr("binding_required");
    const pending = Promise.withResolvers<{ decision: "sent"; retryAfterSeconds: number } | { decision: "restart" }>();
    const cooldown = new ServiceError("稍后重试", 429, 37);
    transport.sendSms.mockReturnValueOnce(pending.promise);
    const sending = qr.sendSms(sms.phoneNumber);
    qr.setActive(false);
    if (outcome === "sent") pending.resolve({ decision: "sent", retryAfterSeconds: 37 });
    else if (outcome === "restart") pending.resolve({ decision: "restart" });
    else pending.reject(cooldown);
    await sending;

    expect(effects.startSmsCountdown.mock.calls).toEqual(outcome === "sent" ? [[37]] : []);
    expect(effects.restoreSmsCountdown.mock.calls).toEqual(outcome === "rejected" ? [[cooldown]] : []);
    if (outcome === "restart") {
      expect(text()).toBe("请重新扫码");
    } else {
      expect(qr.getSnapshot()).toMatchObject({ state: { binding: { error: undefined } }, sendingSms: false });
    }
    qr.setActive(true);
    effects.isSmsCounting.mockReturnValue(true);
    await qr.sendSms(sms.phoneNumber);
    expect(transport.sendSms).toHaveBeenCalledOnce();
  },
);

it("keeps the SMS lock through an SSE restart without taking the page submission lock", async () => {
  const { qr, transport, effects, streams, submission, text } = await openQr("binding_required");
  const pending = Promise.withResolvers<{ decision: "restart" }>();
  transport.sendSms.mockReturnValueOnce(pending.promise);
  qr.switchBindingMethod();
  const sending = qr.sendSms(sms.phoneNumber);

  expect(submission.isSubmitting()).toBe(false);
  expect(qr.getSnapshot().sendingSms).toBe(true);
  qr.switchBindingMethod();
  expect(qr.getSnapshot().state).toMatchObject({ binding: { method: "sms" } });
  await qr.sendSms(sms.phoneNumber);
  await qr.bindSms(sms);
  expect(transport.sendSms).toHaveBeenCalledOnce();
  expect(transport.bindSms).not.toHaveBeenCalled();

  streams[0].emit("restart");
  streams[0].emit("binding_required");
  expect(effects.cancelHumanVerification).toHaveBeenCalledTimes(2);
  expect(streams[0].close).toHaveBeenCalledOnce();
  expect(text()).toBe("请重新扫码");
  await qr.start();
  expect(transport.start).toHaveBeenCalledOnce();

  pending.resolve({ decision: "restart" });
  await sending;
  expect(qr.getSnapshot().sendingSms).toBe(false);
  expect(text()).toBe("请重新扫码");
  transport.start.mockResolvedValueOnce(scan("c".repeat(48)));
  await qr.start();
  expect(text()).toBe("等待手机确认");
  expect(streams[1].id).toBe("c".repeat(48));
  expect(qr.getSnapshot().state).toMatchObject({ binding: { method: "password" } });
});

it("prioritizes generation, submission, failure, renewal and scan feedback in the status text", () => {
  const currentScan = { kind: "scan", status: "consumed", request: scan(), binding: { method: "password" } } as const;
  const cases = [
    [{ kind: "starting" }, true, "正在生成二维码"],
    [{ kind: "start-failed" }, true, "正在完成扫码登录"],
    [{ kind: "start-failed" }, false, "无法生成二维码，请重试"],
    [{ kind: "renew" }, false, "请重新扫码"],
    [{ ...currentScan, completion: { error: "请检查网络" } }, true, "正在完成扫码登录"],
    [{ ...currentScan, completion: { error: "请检查网络" } }, false, "请检查网络"],
    [{ ...currentScan, completion: { error: "" } }, false, "正在检查登录状态"],
    [{ ...currentScan, completion: "attempted" }, false, "正在检查登录状态"],
    [{ kind: "idle" }, false, ""],
  ] as const;
  for (const [state, submitting, expected] of cases) expect(getWechatQrStatusText(state, submitting)).toBe(expected);
});
