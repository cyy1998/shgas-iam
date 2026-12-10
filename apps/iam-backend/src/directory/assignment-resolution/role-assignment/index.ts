import type { DbClient } from "@backend/platform/db";
import { createResolver } from "./internal/resolver";

export interface EffectiveRole {
  readonly id: number;
  readonly roleCode: string;
}

export interface EffectiveRoleDetail extends EffectiveRole {
  readonly roleName: string;
  readonly clientId: number | null;
  readonly clientCode: string | null;
}

export interface ResolveEffectiveRolesInput {
  readonly employmentIds: readonly number[];
  readonly clientId?: number;
  readonly clientCodes?: readonly string[];
}

export interface ResolveAffectedUserIdsInput {
  readonly roleIds: readonly number[];
}

export interface RoleAssignmentResolver {
  readonly resolveEffectiveRoles: (
    input: ResolveEffectiveRolesInput,
  ) => Promise<ReadonlyMap<number, readonly EffectiveRole[]>>;
  readonly resolveEffectiveRoleDetails: (
    input: ResolveEffectiveRolesInput,
  ) => Promise<ReadonlyMap<number, readonly EffectiveRoleDetail[]>>;
  readonly resolveAffectedUserIds: (input: ResolveAffectedUserIdsInput) => Promise<readonly number[]>;
}

export function createRoleAssignmentResolver(db: DbClient): RoleAssignmentResolver {
  return createResolver(db);
}
