import {
  type CreateOrganizationDocumentInvalidationInput,
  createOrganizationDocumentInvalidation,
  type OrganizationDocumentInvalidation,
} from "@backend/documents/core/organization/producer";
import type {
  CreateUserDocumentInvalidationDeps,
  UserDocumentInvalidation,
} from "@backend/documents/core/user/producer";
import { createUserDocumentInvalidation } from "@backend/documents/core/user/producer";
import type { DbClient } from "@backend/platform/db";
import type { SubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import type { AfterCommitLoggerPort, UnitOfWorkPort } from "@backend/platform/unit-of-work";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import type { AdminAuditService } from "@backend/surfaces/admin/services/audit/audit.service";
import { createAdminAuditService } from "@backend/surfaces/admin/services/audit/audit.service";
import { createOrganizationResponsibilityParentLifecycleParticipant } from "@backend/surfaces/admin/services/organization-responsibility/organization-responsibility-parent-lifecycle.participant";
import type { AdminApiRepositories } from "../repositories";
import { createAdminApiRepositories } from "../repositories";
import type { ClockPort } from "../runtime/types";

export interface AdminApiTxPorts {
  repositories: AdminApiRepositories;
  auditService: AdminAuditService;
  responsibilityParentLifecycle: ReturnType<typeof createOrganizationResponsibilityParentLifecycleParticipant>;
  subjectAccessMutation: Pick<SubjectAccessTransitionRepository, "runMutation">;
  userDocumentInvalidation: UserDocumentInvalidation;
  organizationDocumentInvalidation: OrganizationDocumentInvalidation;
}

export interface CreateAdminApiUnitOfWorkOptions {
  db: DbClient;
  logger: AfterCommitLoggerPort;
  userDocumentJobProducer: CreateUserDocumentInvalidationDeps["jobProducer"];
  organizationDocumentJobProducer: CreateOrganizationDocumentInvalidationInput["jobProducer"];
  clock: Pick<ClockPort, "nowDate">;
}

export function createAdminApiUnitOfWork(options: CreateAdminApiUnitOfWorkOptions): UnitOfWorkPort<AdminApiTxPorts> {
  return createUnitOfWork<DbClient, AdminApiTxPorts>({
    db: options.db,
    logger: options.logger,
    createTxPorts: (tx, lifecycle) => {
      const repositories = createAdminApiRepositories(tx);
      const auditService = createAdminAuditService({ auditRepository: repositories.audit });
      const responsibilityParentLifecycle = createOrganizationResponsibilityParentLifecycleParticipant({
        assignmentStore: repositories.organizationResponsibility,
        auditLogWriter: auditService,
      });
      const subjectAccessMutation = createSubjectAccessTransitionRepository(tx);
      const userDocumentInvalidation = createUserDocumentInvalidation({
        db: tx,
        jobProducer: options.userDocumentJobProducer,
        lifecycle,
        clock: options.clock,
      });
      return {
        repositories,
        auditService,
        responsibilityParentLifecycle,
        subjectAccessMutation,
        userDocumentInvalidation,
        organizationDocumentInvalidation: createOrganizationDocumentInvalidation({
          db: tx,
          jobProducer: options.organizationDocumentJobProducer,
          lifecycle,
          clock: options.clock,
        }),
      };
    },
  });
}

export type { UnitOfWorkPort } from "@backend/platform/unit-of-work";
