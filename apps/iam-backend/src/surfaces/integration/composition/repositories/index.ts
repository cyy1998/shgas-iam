import { createEmploymentRepository } from "@backend/directory/repositories/employment.repository";
import { createOrganizationRepository } from "@backend/directory/repositories/organization.repository";
import { createPositionRepository } from "@backend/directory/repositories/position.repository";
import type { DbClient } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import { createUserRepository } from "@backend/surfaces/integration/services/user/user.repository";

export function createIntegrationRepositories(client: DbClient) {
  return {
    audit: createAuditRepository(client),
    employment: createEmploymentRepository(client),
    organization: createOrganizationRepository(client),
    position: createPositionRepository(client, { enabledOnly: true }),
    user: createUserRepository(client),
  };
}

export type IntegrationRepositories = ReturnType<typeof createIntegrationRepositories>;
