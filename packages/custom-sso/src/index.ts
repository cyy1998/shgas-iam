import type { CustomSsoOperations } from "./protocol/operations";

export type CustomSso = ReturnType<CustomSsoOperations["forOperation"]>;
export {
  CustomSsoAdmissionUnavailableError,
  InvalidRedirectUriError,
  InvalidSsoClientError,
} from "./authorization.error";
export { CustomSsoClientDeliveryUnauthorizedError } from "./client-delivery.error";
export type { CustomSsoAuditPort, CustomSsoLoggerPort } from "./custom-sso.port";
export { createSsoRedirectUrlValidator } from "./internal/redirect-url.validator";
export type { CustomSsoSubjectDeliveryCapability } from "./internal/subject-delivery";
export { CustomSsoTrafficGateUnavailableError } from "./internal/traffic-gate";
export type { CustomSsoAuthorization, CustomSsoAuthorizationOptions } from "./protocol/authorization";
export { createCustomSsoAuthorization } from "./protocol/authorization";
export type {
  CustomSsoExchangeResult,
  CustomSsoOperations,
  CustomSsoOperationsOptions,
} from "./protocol/operations";
export {
  CustomSsoExchangeFailure,
  CustomSsoManagedFailure,
  createCustomSsoOperations,
} from "./protocol/operations";
export { CustomSsoStateUnavailableError } from "./protocol/state";
export { CustomSsoRequestMismatchError } from "./protocol-validation.error";
