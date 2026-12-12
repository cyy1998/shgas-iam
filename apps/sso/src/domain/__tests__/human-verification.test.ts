import { AuthErrorCode } from "@iam/contracts-auth";
import { expect, it, vi } from "vitest";
import { withHumanVerification } from "../human-verification";
import { HumanVerificationCancelled, ServiceError } from "../service-error";

const challenge = new ServiceError("需要安全校验", AuthErrorCode.HumanVerificationRequired, undefined, "ticket");

it("does not challenge successful operations or unrelated failures", async () => {
  const solveCap = vi.fn();
  const failure = new ServiceError("失败", AuthErrorCode.LoginFailed);
  await expect(withHumanVerification("passwordLogin", async () => "done", { solveCap })).resolves.toBe("done");
  await expect(
    withHumanVerification(
      "passwordLogin",
      async () => {
        throw failure;
      },
      { solveCap },
    ),
  ).rejects.toBe(failure);
  expect(solveCap).not.toHaveBeenCalled();
});

it("retries with the solved token only once even if challenged again", async () => {
  const solveCap = vi.fn().mockResolvedValue("token");
  const operation = vi.fn().mockRejectedValue(challenge);
  const promptImageCaptcha = vi.fn();
  const signal = new AbortController().signal;
  await expect(withHumanVerification("mobileLogin", operation, { solveCap, promptImageCaptcha, signal })).rejects.toBe(
    challenge,
  );
  expect(solveCap).toHaveBeenCalledExactlyOnceWith("mobileLogin", signal);
  expect(operation.mock.calls).toEqual([[], ["token"]]);
  expect(promptImageCaptcha).not.toHaveBeenCalled();
});

it("retries with an image proof instead of a token if the solver fails", async () => {
  const operation = vi.fn().mockRejectedValueOnce(challenge).mockResolvedValueOnce("ok");
  const promptImageCaptcha = vi.fn().mockResolvedValue("proof");
  await expect(
    withHumanVerification("passwordReset", operation, {
      solveCap: vi.fn().mockRejectedValue(new Error()),
      promptImageCaptcha,
    }),
  ).resolves.toBe("ok");
  expect(promptImageCaptcha).toHaveBeenCalledExactlyOnceWith("ticket");
  expect(operation.mock.calls).toEqual([[], [undefined, "proof"]]);
});

it("does not retry or prompt after cancellation during verification", async () => {
  const controller = new AbortController();
  const operation = vi.fn().mockRejectedValue(challenge);
  const promptImageCaptcha = vi.fn();
  await expect(
    withHumanVerification("sendSmsCode", operation, {
      signal: controller.signal,
      solveCap: async () => {
        controller.abort();
        return "late-token";
      },
      promptImageCaptcha,
    }),
  ).rejects.toBeInstanceOf(HumanVerificationCancelled);
  expect(operation).toHaveBeenCalledTimes(1);
  expect(promptImageCaptcha).not.toHaveBeenCalled();
});
