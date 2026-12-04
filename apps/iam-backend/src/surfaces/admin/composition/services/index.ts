import type { RoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import { createDelegationService } from "@backend/directory/delegation";
import type { DbClient } from "@backend/platform/db";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createAuditRepository } from "@backend/surfaces/admin/services/audit/audit.repository";
import type { AdminAuditService } from "@backend/surfaces/admin/services/audit/audit.service";
import { createAdminAuditService } from "@backend/surfaces/admin/services/audit/audit.service";
import { createClientService } from "@backend/surfaces/admin/services/client/client.service";
import { createCustomAttributeDefinitionService } from "@backend/surfaces/admin/services/custom-attribute/custom-attribute.service";
import { createEmploymentService } from "@backend/surfaces/admin/services/employment/employment.service";
import { createOrganizationService } from "@backend/surfaces/admin/services/organization/organization.service";
import { createOrganizationResponsibilityService } from "@backend/surfaces/admin/services/organization-responsibility/organization-responsibility.service";
import { createPositionService } from "@backend/surfaces/admin/services/position/position.service";
import { createRoleService } from "@backend/surfaces/admin/services/role/role.service";
import type { AdminApiRepositories } from "../repositories";
import { createRootSecurityComposition } from "../root-security";
import type { AdminApiRuntimePorts } from "../runtime/types";
import type { AdminApiSession } from "../session";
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
  unitOfWork: AdminApiUnitOfWork;
}

export function createAdminApiServices(options: CreateAdminApiServicesOptions) {
  const { roleAssignmentResolver, runtime, repositories, session, unitOfWork } = options;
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
      uow: mapUnitOfWork(unitOfWork, (tx) => ({
        userRepository: tx.repositories.user,
        customAttributeDefinitions: tx.repositories.customAttribute,
        auditService: tx.auditService,
        subjectAccessMutation: tx.subjectAccessMutation,
        userDocumentInvalidation: tx.userDocumentInvalidation,
      })),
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

  const organizationService = createOrganizationService({
    organizationRepository: repositories.organization,
    customAttributeDefinitions: repositories.customAttribute,
    responsibilityReader: repositories.organizationResponsibility,
    uow: mapUnitOfWork(unitOfWork, (tx) => ({
      organizationRepository: tx.repositories.organization,
      customAttributeDefinitions: tx.repositories.customAttribute,
      auditService: tx.auditService,
      responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
      userDocumentInvalidation: tx.userDocumentInvalidation,
      organizationDocumentInvalidation: tx.organizationDocumentInvalidation,
    })),
  });
  const organizationResponsibilityService = createOrganizationResponsibilityService({
    repository: repositories.organizationResponsibility,
  });

  const positionService = createPositionService({
    positionRepository: repositories.position,
    customAttributeDefinitions: repositories.customAttribute,
    uow: mapUnitOfWork(unitOfWork, (tx) => ({
      positionRepository: tx.repositories.position,
      customAttributeDefinitions: tx.repositories.customAttribute,
      auditService: tx.auditService,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });

  const roleService = createRoleService({
    roleRepository: repositories.role,
    uow: mapUnitOfWork(unitOfWork, (tx) => ({
      roleRepository: tx.repositories.role,
      auditService: tx.auditService,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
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
    customAttribute: createCustomAttributeDefinitionService({
      reader: repositories.customAttribute,
      uow: mapUnitOfWork(unitOfWork, (tx) => ({
        definitions: tx.repositories.customAttribute,
        audit: tx.auditService,
        userDocumentInvalidation: tx.userDocumentInvalidation,
        organizationDocumentInvalidation: tx.organizationDocumentInvalidation,
      })),
    }),
    employment: employmentService,
    organization: organizationService,
    organizationResponsibility: organizationResponsibilityService,
    position: positionService,
    role: roleService,
    rootSecurity,
    sessionManagement: rootSecurity.sessionManagement,
    user: rootSecurity.user,
  };
}

export type AdminApiServices = ReturnType<typeof createAdminApiServices>;
