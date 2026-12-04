import { CustomError } from "@backend/platform/runtime/errors";
import { AuthErrorCode } from "@iam/contracts-auth";
import { BAD_REQUEST } from "@iam/contracts-core/http";

export class InvalidHumanVerificationSiteError extends CustomError {
  constructor(message: string = "无效人机校验站点") {
    super(message, {
      code: AuthErrorCode.InvalidHumanVerificationSite,
      httpStatus: BAD_REQUEST,
    });
    this.name = "InvalidHumanVerificationSiteError";
  }
}

export class HumanVerificationRequiredError extends CustomError {
  readonly #imageCaptchaTicket?: string;

  constructor(message: string = "需要人机校验", imageCaptchaTicket?: string) {
    super(message, {
      code: AuthErrorCode.HumanVerificationRequired,
      httpStatus: BAD_REQUEST,
    });
    this.name = "HumanVerificationRequiredError";
    this.#imageCaptchaTicket = imageCaptchaTicket;
  }

  get imageCaptchaTicket() {
    return this.#imageCaptchaTicket;
  }
}

export function isHumanVerificationRequiredError(error: unknown): boolean {
  return (
    error instanceof HumanVerificationRequiredError ||
    (error instanceof CustomError && error.code === AuthErrorCode.HumanVerificationRequired)
  );
}
