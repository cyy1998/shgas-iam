import { mapRetryableUnavailableError } from "@iam/api-core/http";
import {
  createPublicAuthenticationHandler,
  type PublicAuthenticationDeps,
} from "@iam/api-core/middlewares/public-authentication";
import {
  CustomSsoClientDeliveryUnauthorizedError,
  CustomSsoRequestMismatchError,
  type CustomSsoSubjectDeliveryCapability,
} from "@iam/custom-sso";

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
