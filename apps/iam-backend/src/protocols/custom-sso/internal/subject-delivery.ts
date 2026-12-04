import type { CustomSsoSubjectProjection } from "@iam/contracts-core/custom-sso-wire";

export interface CustomSsoSubjectDeliveryCapability {
  resolveUserInfo: () => Promise<CustomSsoSubjectProjection>;
}
