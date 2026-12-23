import { APP_TITLE } from "@sso/constants/config";
import { expect, it, vi } from "vitest";
import { parseLoginContinuation } from "../login-continuation";
import { createLoginEntryController, type LoginEntryPort } from "../login-entry-controller";

const handle = "a".repeat(43);
const oidcSearch = `?oidcReturn=${handle}`;
const customSearch = `?ssoReturn=${handle}`;
const login = {
  status: "login",
  verified: true,
  application: { clientName: "  费用报销  ", clientCode: "expenses" },
  reauth: true,
} as const;

function fixture(search = customSearch) {
  const timers = new Set<{ callback: () => void; delayMs: number }>();
  const port = {
    checkGuard: vi.fn<LoginEntryPort["checkGuard"]>().mockResolvedValue(login),
    fetchCapabilities: vi.fn<LoginEntryPort["fetchCapabilities"]>().mockResolvedValue({ wechatQrEnabled: false }),
    replaceLocation: vi.fn<LoginEntryPort["replaceLocation"]>(),
    scheduleTimeout(callback, delayMs) {
      const timer = { callback, delayMs };
      timers.add(timer);
      return () => timers.delete(timer);
    },
  } satisfies LoginEntryPort;
  return { port, timers, entry: createLoginEntryController(parseLoginContinuation(search), port) };
}

function settle() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

it.each([
  ["?forceLogin=1", "unsafe"],
  ["?oidcReturn=", "unsafe"],
  [`${oidcSearch}&ssoReturn=${handle}`, "unsafe"],
  ["?ssoReturn=not-a-handle", "invalid_request"],
])("holds the guard for %s without network requests", (search, status) => {
  const { entry, port } = fixture(search);
  entry.start();
  entry.retry();
  entry.submission.continueNow();

  expect(entry.getSnapshot()).toEqual({ status });
  expect(port.checkGuard).not.toHaveBeenCalled();
  expect(port.fetchCapabilities).not.toHaveBeenCalled();
  expect(port.replaceLocation).not.toHaveBeenCalled();
});

it("checks the target and capabilities in parallel and exposes QR only after both allow it", async () => {
  const { entry, port } = fixture(oidcSearch);
  const capabilities = Promise.withResolvers<{ wechatQrEnabled: boolean }>();
  port.fetchCapabilities.mockReturnValue(capabilities.promise);
  entry.start();

  expect(entry.getSnapshot()).toEqual({ status: "checking" });
  expect(port.fetchCapabilities).toHaveBeenCalledOnce();
  expect(port.checkGuard).toHaveBeenCalledExactlyOnceWith({ protocol: "oidc", handle }, expect.any(AbortSignal));
  await settle();
  expect(entry.getSnapshot()).toMatchObject({
    status: "login",
    clientLabel: "费用报销",
    reauth: true,
    canWechatQr: false,
  });

  capabilities.resolve({ wechatQrEnabled: true });
  await settle();
  expect(entry.getSnapshot()).toMatchObject({ status: "login", canWechatQr: true });
});

it("uses the application code for a blank name and trusts only the guard for reauthentication", async () => {
  const { entry, port } = fixture(`${customSearch}&forceLogin=1`);
  port.checkGuard.mockResolvedValue({
    ...login,
    reauth: false,
    application: { clientName: "  ", clientCode: "expenses" },
  });
  port.fetchCapabilities.mockRejectedValue(new Error("capabilities offline"));
  entry.start();
  await settle();

  expect(entry.getSnapshot()).toMatchObject({
    status: "login",
    clientLabel: "expenses",
    reauth: false,
    canWechatQr: false,
  });
});

it("allows unverified account login with the portal title while keeping QR closed", async () => {
  const { entry, port } = fixture();
  const guard = Promise.withResolvers<Awaited<ReturnType<LoginEntryPort["checkGuard"]>>>();
  port.checkGuard.mockReturnValue(guard.promise);
  port.fetchCapabilities.mockResolvedValue({ wechatQrEnabled: true });
  entry.start();
  await settle();
  expect(entry.getSnapshot()).toEqual({ status: "checking" });

  guard.resolve({ status: "login", verified: false, application: null, reauth: false });
  await settle();
  expect(entry.getSnapshot()).toMatchObject({
    status: "login",
    clientLabel: APP_TITLE,
    reauth: false,
    canWechatQr: false,
  });
});

it.each([
  [oidcSearch, `/oidc/resume?oidcReturn=${handle}`],
  [customSearch, `/sso/resume?ssoReturn=${handle}`],
])("navigates directly when the guard allows %s to continue", async (search, target) => {
  const { entry, port, timers } = fixture(`${search}&loginType=SMS`);
  port.checkGuard.mockResolvedValue({ status: "continue" });
  entry.start();
  await settle();

  expect(entry.getSnapshot()).toEqual({ status: "continuing" });
  expect(port.replaceLocation).toHaveBeenCalledExactlyOnceWith(target);
  expect(entry.submission.isSubmitting()).toBe(true);
  expect(timers.size).toBe(0);
});

it("aborts the guard after ten seconds and retries only on demand without accepting the stale response", async () => {
  const { entry, port, timers } = fixture();
  const stale = Promise.withResolvers<{ status: "continue" }>();
  const current = Promise.withResolvers<typeof login>();
  port.checkGuard.mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise);
  entry.start();
  entry.retry();

  const [timer] = timers;
  expect(timer.delayMs).toBe(10_000);
  timer.callback();
  expect(port.checkGuard.mock.calls[0][1].aborted).toBe(true);
  expect(entry.getSnapshot()).toEqual({ status: "unavailable" });
  await settle();
  expect(port.checkGuard).toHaveBeenCalledOnce();

  entry.retry();
  expect(entry.getSnapshot()).toEqual({ status: "checking" });
  stale.resolve({ status: "continue" });
  await settle();
  expect(entry.getSnapshot()).toEqual({ status: "checking" });
  current.resolve(login);
  await settle();
  expect(entry.getSnapshot()).toMatchObject({ status: "login" });
  expect(port.fetchCapabilities).toHaveBeenCalledOnce();
  expect(port.replaceLocation).not.toHaveBeenCalled();
  expect(timers.size).toBe(0);
});

it.each(["invalid_request", "unavailable"] as const)(
  "only offers guard retry after %s when it is transient",
  async (status) => {
    const { entry, port } = fixture();
    if (status === "unavailable") port.checkGuard.mockRejectedValueOnce(new Error("guard offline"));
    else port.checkGuard.mockResolvedValueOnce({ status });
    entry.start();
    await settle();
    expect(entry.getSnapshot()).toEqual({ status });
    expect(port.checkGuard).toHaveBeenCalledOnce();

    entry.retry();
    expect(port.checkGuard).toHaveBeenCalledTimes(status === "unavailable" ? 2 : 1);
  },
);

it("holds a changed target before the next check starts", async () => {
  const { entry, port } = fixture();
  entry.start();
  await settle();
  expect(entry.getSnapshot()).toMatchObject({ status: "login" });

  const replacement = createLoginEntryController(parseLoginContinuation(oidcSearch), port);
  expect(replacement.getSnapshot()).toEqual({ status: "checking" });
  expect(port.checkGuard).toHaveBeenCalledOnce();
  entry.dispose();
  replacement.start();
  expect(port.checkGuard).toHaveBeenLastCalledWith({ protocol: "oidc", handle }, expect.any(AbortSignal));
});

it("discards guard and capability responses across disposal and a fresh mount", async () => {
  const { entry, port, timers } = fixture();
  const staleGuard = Promise.withResolvers<{ status: "continue" }>();
  const staleCapabilities = Promise.withResolvers<{ wechatQrEnabled: boolean }>();
  port.checkGuard.mockReturnValueOnce(staleGuard.promise);
  port.fetchCapabilities.mockReturnValueOnce(staleCapabilities.promise);
  entry.start();
  entry.dispose();

  expect(port.checkGuard.mock.calls[0][1].aborted).toBe(true);
  expect(port.fetchCapabilities.mock.calls[0][0].aborted).toBe(true);
  expect(timers.size).toBe(0);
  entry.start();
  staleGuard.resolve({ status: "continue" });
  staleCapabilities.resolve({ wechatQrEnabled: true });
  await settle();
  expect(entry.getSnapshot()).toMatchObject({ status: "login", canWechatQr: false });
  expect(port.replaceLocation).not.toHaveBeenCalled();
});

it("serializes submissions and keeps the lock through browser replacement", async () => {
  const { entry, port } = fixture();
  entry.start();
  const { submission } = entry;
  const operation = Promise.withResolvers<void>();
  const duplicate = vi.fn(async () => {});
  const wasBusy: boolean[] = [];
  submission.subscribe(() => wasBusy.push(submission.isSubmitting()));
  port.replaceLocation.mockImplementation(() => {
    expect(submission.isSubmitting()).toBe(true);
  });

  const running = submission.run(async ({ continueNow }) => {
    await operation.promise;
    continueNow();
  });
  expect(submission.isSubmitting()).toBe(true);
  expect(await submission.run(duplicate)).toBe(false);
  submission.continueNow();
  expect(port.replaceLocation).not.toHaveBeenCalled();
  operation.resolve();
  expect(await running).toBe(true);

  submission.continueNow();
  expect(await submission.run(duplicate)).toBe(false);
  expect(duplicate).not.toHaveBeenCalled();
  expect(wasBusy).toEqual([true, true]);
  expect(port.replaceLocation).toHaveBeenCalledExactlyOnceWith(`/sso/resume?ssoReturn=${handle}`);
});

it("releases a submission on ordinary results and on rejection, then allows a direct continuation", async () => {
  const { entry, port } = fixture(oidcSearch);
  entry.start();
  const { submission } = entry;
  const error = new Error("request failed");
  const wasBusy: boolean[] = [];
  const stop = submission.subscribe(() => wasBusy.push(submission.isSubmitting()));
  let failure: unknown;

  try {
    await submission.run(async () => {
      throw error;
    });
  } catch (caught) {
    failure = caught;
  }
  expect(failure).toBe(error);
  expect(await submission.run(async () => {})).toBe(true);
  expect(submission.isSubmitting()).toBe(false);
  stop();
  submission.continueNow();

  expect(wasBusy).toEqual([true, false, true, false]);
  expect(submission.isSubmitting()).toBe(true);
  expect(port.replaceLocation).toHaveBeenCalledExactlyOnceWith(`/oidc/resume?oidcReturn=${handle}`);
});

it("cannot continue an old submission after the target is disposed", async () => {
  const { entry, port } = fixture();
  entry.start();
  const pending = Promise.withResolvers<void>();
  let stillCurrent: boolean | undefined;
  const first = entry.submission.run(async ({ isCurrent, continueNow }) => {
    await pending.promise;
    stillCurrent = isCurrent();
    continueNow();
  });
  entry.dispose();
  entry.start();

  pending.resolve();
  await first;
  expect(stillCurrent).toBe(false);
  expect(entry.submission.isSubmitting()).toBe(false);
  expect(port.replaceLocation).not.toHaveBeenCalled();
});
