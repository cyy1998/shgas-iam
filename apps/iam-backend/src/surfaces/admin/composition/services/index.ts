import type { RoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import { createCustomAttributeDefinitionCommands } from "@backend/directory/custom-attribute/admin-commands";
import { createCustomAttributeDefinitionQueries } from "@backend/directory/custom-attribute/admin-queries";
import { createDelegationService } from "@backend/directory/delegation";
import { createEmploymentService } from "@backend/directory/employment/admin-queries";
import { createOrganizationCommands } from "@backend/directory/organization/admin-commands";
import { createOrganizationQueries } from "@backend/directory/organization/admin-queries";
import { createOrganizationResponsibilityService } from "@backend/directory/organization-responsibility/admin-queries";
import { createPositionCommands } from "@backend/directory/position/admin-commands";
import { createPositionQueries } from "@backend/directory/position/admin-queries";
import { createRoleCommands } from "@backend/directory/role/admin-commands";
import { createRoleQueries } from "@backend/directory/role/admin-queries";
import type { DbClient } from "@backend/platform/db";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createAuditRepository } from "@backend/surfaces/admin/services/audit/audit.repository";
import type { AdminAuditService } from "@backend/surfaces/admin/services/audit/audit.service";
import { createAdminAuditService } from "@backend/surfaces/admin/services/audit/audit.service";
import { createClientService } from "@backend/surfaces/admin/services/client/client.service";
import type { AdminApiRepositories } from "../repositories";
import { createRootSecurityComposition } from "../root-security";
import type { AdminApiRuntimePorts } from "../runtime/types";
import type { AdminApiSession } from "../session";
import type { createAdminDirectoryCommandDependencies } from "../source-commands";
import type { createAdminApiUnitOfWork } from "../tx";
import { createClientAdmissionManagement } from "./client-admission-management";
import { createClientSsoSnapshotManagement } from "./client-sso-snapshots";

type AdminApiUnitOfWork = ReturnType<typeof createAdminApiUnitOfWork>;

export interface CreateAdminApiServicesOptions {
  db: DbClient;
  auditService: Pick<AdminAuditService, "recordAuditLog">;
  roleAssignmentResolver: RoleAssignmentResolver;
  runtime: AdminApiRuntimePorts;
  repositories: AdminApiRepositories;
  session: Pick<
    AdminApiSession,
    "kernel" | "loginRestriction" | "revocation" | "subjectAccessLifecycle" | "subjectAccess"
  >;
  source: ReturnType<typeof createAdminDirectoryCommandDependencies>;
  unitOfWork: AdminApiUnitOfWork;
}

export function createAdminApiServices(options: CreateAdminApiServicesOptions) {
  const { roleAssignmentResolver, runtime, repositories, session, source, unitOfWork } = options;
  const rootSecurity = createRootSecurityComposition({
    kernel: session.kernel,
    barrier: session.subjectAccess,
    config: { allowedClientCodes: runtime.config.auth.adminClientCodes },
    sessions: {
      audit: options.auditService,
      loginRestrictions: session.loginRestriction,
      logger: runtime.logger,
      users: repositories.user,
    },
    user: {
      userRepository: repositories.user,
      customAttributeDefinitions: repositories.customAttribute,
      employmentRepository: repositories.employment,
      roleAssignmentResolver,
      roleRepository: repositories.role,
      passwordHasher: runtime.passwordHasher,
      random: runtime.random,
      subjectAccessLifecycle: session.subjectAccessLifecycle,
      uow: source.uow,
      recordUserDocumentChanges: source.recordUserDocumentChanges,
    },
  });

  const clientSso = createClientSsoSnapshotManagement({
    clientCache: runtime.integrations.clientCache,
    db: options.db,
    redis: runtime.redis,
    logger: runtime.logger,
    sessionTermination: {
      async revokeClientSessions(clientCode) {
        const result = await rootSecurity.revocation.revokeClientSessions(clientCode);
        if (result.unfinished.length > 0) throw new Error("Client session termination was not confirmed");
        return result;
      },
    },
  });
  const clientService = createClientService({
    clientRepository: repositories.client,
    clientCache: runtime.integrations.clientCache,
    clientRuntimeInvalidation: clientSso.snapshots,
    clientMutationLogger: runtime.logger,
    management: clientSso.management.service,
    uow: mapUnitOfWork(unitOfWork, (tx) => ({
      clientRepository: tx.repositories.client,
      auditService: tx.auditService,
    })),
  });

  const organizationResponsibilityService = createOrganizationResponsibilityService({
    repository: repositories.organizationResponsibility,
  });

  const employmentService = createEmploymentService({
    employmentRepository: repositories.employment,
    roleAssignmentResolver,
    roleRepository: repositories.role,
  });

  return {
    delegation: createDelegationService({
      db: options.db,
      recordAudit: async (tx, event) => {
        await createAdminAuditService({ auditRepository: createAuditRepository(tx) }).recordAuditLog(event);
      },
    }),
    client: clientService,
    clientAdmission: createClientAdmissionManagement({
      db: options.db,
      adminClientCodes: runtime.config.auth.adminClientCodes,
      invalidation: clientSso.snapshots,
      logger: runtime.logger,
    }),
    clientSso: clientSso.management,
    customAttribute: {
      ...createCustomAttributeDefinitionQueries(repositories.customAttribute),
      ...createCustomAttributeDefinitionCommands(source),
    },
    employment: employmentService,
    organization: {
      ...createOrganizationQueries({
        organizationRepository: repositories.organization,
        customAttributeDefinitions: repositories.customAttribute,
        responsibilityReader: repositories.organizationResponsibility,
      }),
      ...createOrganizationCommands({ ...source, organizationRepository: repositories.organization }),
    },
    organizationResponsibility: organizationResponsibilityService,
    position: {
      ...createPositionQueries({
        positionRepository: repositories.position,
        customAttributeDefinitions: repositories.customAttribute,
      }),
      ...createPositionCommands(source),
    },
    role: {
      ...createRoleQueries(repositories.role),
      ...createRoleCommands(source),
    },
    rootSecurity,
    sessionManagement: rootSecurity.sessionManagement,
    user: rootSecurity.user,
  };
}

export type AdminApiServices = ReturnType<typeof createAdminApiServices>;
