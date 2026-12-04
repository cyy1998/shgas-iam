import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { CustomSsoClientDeliveryUnauthorizedError } from "./client-delivery.error";

/** A valid object submitted outside its intended request must remain recoverable. */
export class CustomSsoRequestMismatchError extends AuthzUnauthorizedError {
  constructor() {
    super("未登录");
    this.name = "CustomSsoRequestMismatchError";
  }
}

export function shouldPreserveCustomSsoSessionCookie(error: AuthzUnauthorizedError, clientCode: string) {
  return (
    error instanceof CustomSsoRequestMismatchError ||
    (clientCode === "iam" && error instanceof CustomSsoClientDeliveryUnauthorizedError)
  );
}
