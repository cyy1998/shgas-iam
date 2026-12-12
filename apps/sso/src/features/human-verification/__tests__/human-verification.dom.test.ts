import { AuthErrorCode } from "@iam/contracts-auth";
import { withHumanVerification } from "@sso/domain/human-verification";
import { HumanVerificationCancelled, ServiceError } from "@sso/domain/service-error";
import { afterEach, describe, expect, it, vi } from "vitest";
import { solveCap } from "../internal/cap-browser-solver";

const capSolve = vi.hoisted(() => vi.fn());

vi.mock("cap-widget", () => {
  function MockCap() {
    return {
      solve: capSolve,
    };
  }

  return { default: vi.fn(MockCap) };
});

describe("withHumanVerification", () => {
  afterEach(() => {
    capSolve.mockReset();
    vi.restoreAllMocks();
    window.CAP_CUSTOM_FETCH = undefined;
  });

  it("returns the original operation result when no verification is required", async () => {
    const operation = vi.fn().mockResolvedValue("ok");

    expect(await withHumanVerification("passwordLogin", operation, { solveCap })).toBe("ok");

    expect(operation.mock.calls).toEqual([[]]);
    expect(capSolve).not.toHaveBeenCalled();
  });

  it("solves Cap and retries with the returned token", async () => {
    const operation = vi
      .fn()
      .mockRejectedValueOnce(new ServiceError("需要安全校验", AuthErrorCode.HumanVerificationRequired))
      .mockResolvedValueOnce("verified");
    capSolve.mockResolvedValue({ success: true, token: "cap-token" });

    expect(await withHumanVerification("mobileLogin", operation, { solveCap })).toBe("verified");

    expect(operation.mock.calls).toEqual([[], ["cap-token"]]);
    expect(window.CAP_CUSTOM_FETCH).toBeUndefined();
  });

  it("throws a service error without retrying when Cap fails without a ticket", async () => {
    const operation = vi
      .fn()
      .mockRejectedValue(new ServiceError("需要安全校验", AuthErrorCode.HumanVerificationRequired));
    capSolve.mockResolvedValue({ success: false });

    const error: unknown = await withHumanVerification("sendSmsCode", operation, { solveCap }).catch((error) => error);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error).toMatchObject({
      code: AuthErrorCode.HumanVerificationRequired,
      message: "安全校验失败，请重试",
    });

    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("retries the original operation once with the proof when Cap fails", async () => {
    const operation = vi
      .fn()
      .mockRejectedValueOnce(
        new ServiceError("需要安全校验", AuthErrorCode.HumanVerificationRequired, undefined, "ticket"),
      )
      .mockResolvedValueOnce("verified");
    capSolve.mockResolvedValue({ success: false });
    const promptImageCaptcha = vi.fn().mockResolvedValue("image-proof");

    expect(await withHumanVerification("passwordLogin", operation, { solveCap, promptImageCaptcha })).toBe("verified");
    expect(promptImageCaptcha).toHaveBeenCalledExactlyOnceWith("ticket");
    expect(operation.mock.calls).toEqual([[], [undefined, "image-proof"]]);
  });

  it("switches after ten seconds and releases the Cap fetch override", async () => {
    vi.useFakeTimers();
    try {
      const operation = vi
        .fn()
        .mockRejectedValueOnce(
          new ServiceError("需要安全校验", AuthErrorCode.HumanVerificationRequired, undefined, "ticket"),
        )
        .mockResolvedValueOnce("verified");
      capSolve.mockReturnValue(new Promise(() => {}));
      const promptImageCaptcha = vi.fn().mockResolvedValue("image-proof");
      const verification = withHumanVerification("sendSmsCode", operation, { solveCap, promptImageCaptcha });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(promptImageCaptcha).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await verification).toBe("verified");
      expect(promptImageCaptcha).toHaveBeenCalledExactlyOnceWith("ticket");
      expect(window.CAP_CUSTOM_FETCH).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not resubmit the operation after the image prompt is cancelled", async () => {
    const operation = vi
      .fn()
      .mockRejectedValue(
        new ServiceError("需要安全校验", AuthErrorCode.HumanVerificationRequired, undefined, "ticket"),
      );
    capSolve.mockResolvedValue({ success: false });
    const promptImageCaptcha = vi.fn().mockResolvedValue(undefined);

    const error: unknown = await withHumanVerification("mobileLogin", operation, {
      solveCap,
      promptImageCaptcha,
    }).catch((error) => error);
    expect(error).toBeInstanceOf(HumanVerificationCancelled);
    expect(error).toMatchObject({
      message: "已取消安全校验",
    });
    expect(operation).toHaveBeenCalledTimes(1);
  });
});
