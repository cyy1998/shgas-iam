import type { DbClient } from "@backend/platform/db";
import { createResolver } from "./internal/resolver";
import type { RoleAssignmentResolver } from "./types";

export type {
  EffectiveRole,
  EffectiveRoleDetail,
  ResolveAffectedUserIdsInput,
  ResolveEffectiveRolesInput,
  RoleAssignmentResolver,
} from "./types";

export function createRoleAssignmentResolver(db: DbClient): RoleAssignmentResolver {
  return createResolver(db);
}
