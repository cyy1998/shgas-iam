import type { DbClient } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import { createEmploymentRepository } from "@backend/surfaces/integration/services/employment/employment.repository";
import { createOrganizationRepository } from "@backend/surfaces/integration/services/organization/organization.repository";
import { createPositionRepository } from "@backend/surfaces/integration/services/position/position.repository";
import { createUserRepository } from "@backend/surfaces/integration/services/user/user.repository";

export function createIntegrationRepositories(client: DbClient) {
  return {
    audit: createAuditRepository(client),
    employment: createEmploymentRepository(client),
    organization: createOrganizationRepository(client),
    position: createPositionRepository(client),
    user: createUserRepository(client),
  };
}

export type IntegrationRepositories = ReturnType<typeof createIntegrationRepositories>;
