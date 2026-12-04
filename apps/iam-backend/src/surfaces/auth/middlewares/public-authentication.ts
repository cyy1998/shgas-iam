import { mapRetryableUnavailableError } from "@backend/platform/http/http";
import {
  createPublicAuthenticationHandler,
  type PublicAuthenticationDeps,
} from "@backend/platform/http/middlewares/public-authentication";
import {
  CustomSsoClientDeliveryUnauthorizedError,
  CustomSsoRequestMismatchError,
  type CustomSsoSubjectDeliveryCapability,
} from "@backend/protocols/custom-sso";

export function createApiPublicAuthenticationHandler(
  deps: Omit<
    PublicAuthenticationDeps<CustomSsoSubjectDeliveryCapability>,
    "mapRetryableError" | "shouldPreserveSessionCookie"
  >,
) {
  return createPublicAuthenticationHandler({
    ...deps,
    mapRetryableError: mapRetryableUnavailableError,
    shouldPreserveSessionCookie: (error, clientCode) =>
      error instanceof CustomSsoRequestMismatchError ||
      (clientCode === "iam" && error instanceof CustomSsoClientDeliveryUnauthorizedError),
  });
}
