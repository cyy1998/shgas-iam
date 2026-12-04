import type { DbClient } from "@backend/platform/db";
import { createAuditRepository } from "@backend/surfaces/admin/services/audit/audit.repository";
import { createClientRepository } from "@backend/surfaces/admin/services/client/client.repository";
import { createCustomAttributeRepository } from "@backend/surfaces/admin/services/custom-attribute/custom-attribute.repository";
import { createEmploymentRepository } from "@backend/surfaces/admin/services/employment/employment.repository";
import { createOrganizationRepository } from "@backend/surfaces/admin/services/organization/organization.repository";
import { createOrganizationResponsibilityRepository } from "@backend/surfaces/admin/services/organization-responsibility/organization-responsibility.repository";
import { createPositionRepository } from "@backend/surfaces/admin/services/position/position.repository";
import { createRoleRepository } from "@backend/surfaces/admin/services/role/role.repository";
import { createUserRepository } from "@backend/surfaces/admin/services/user/user.repository";

export function createAdminApiRepositories(client: DbClient) {
  return {
    audit: createAuditRepository(client),
    client: createClientRepository(client),
    customAttribute: createCustomAttributeRepository(client),
    employment: createEmploymentRepository(client),
    organization: createOrganizationRepository(client),
    organizationResponsibility: createOrganizationResponsibilityRepository(client),
    position: createPositionRepository(client),
    role: createRoleRepository(client),
    user: createUserRepository(client),
  };
}

export type AdminApiRepositories = ReturnType<typeof createAdminApiRepositories>;
