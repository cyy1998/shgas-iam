import { AuthErrorCode } from "@iam/contracts-auth";

export class ServiceError extends Error {
  constructor(
    message: string,
    public readonly code: number | string,
    public readonly retryAfterSeconds?: number,
    public readonly imageCaptchaTicket?: string,
    public readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "ServiceError";
  }
}

export class HumanVerificationCancelled extends ServiceError {
  constructor() {
    super("已取消安全校验", AuthErrorCode.HumanVerificationRequired);
  }
}
