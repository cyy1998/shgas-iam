import { createCustomAttributeRepository } from "@backend/directory/custom-attribute/admin-queries";
import { createEmploymentRepository } from "@backend/directory/employment/admin-queries";
import { createOrganizationRepository } from "@backend/directory/organization/admin-queries";
import { createOrganizationResponsibilityRepository } from "@backend/directory/organization-responsibility/admin-queries";
import { createPositionRepository } from "@backend/directory/position/admin-queries";
import { createRoleRepository } from "@backend/directory/role/admin-queries";
import { createUserFacts } from "@backend/directory/user/facts";
import type { DbClient } from "@backend/platform/db";
import { createAuditRepository } from "@backend/surfaces/admin/services/audit/audit.repository";
import { createClientRepository } from "@backend/surfaces/admin/services/client/client.repository";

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
    user: createUserFacts(client),
  };
}

export type AdminApiRepositories = ReturnType<typeof createAdminApiRepositories>;
