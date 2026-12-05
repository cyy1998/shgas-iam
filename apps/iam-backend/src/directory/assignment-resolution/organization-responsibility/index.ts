import type { DbClient } from "@backend/platform/db";
import type { OrganizationResponsibilityResolver } from "./errors.ts";
import { createResolver } from "./internal/resolver.ts";

export {
  type EffectiveOrganizationResponsibility,
  OrganizationResponsibilityIntegrityError,
  type OrganizationResponsibilityIntegrityFailureReason,
  type OrganizationResponsibilityResolver,
  type ResolveEffectiveResponsibilitiesInput,
  type ResolveHolderEmploymentIdsByTypesInput,
  type ResolveHolderEmploymentIdsInput,
} from "./errors.ts";

export function createOrganizationResponsibilityResolver(db: DbClient): OrganizationResponsibilityResolver {
  return createResolver(db);
}
