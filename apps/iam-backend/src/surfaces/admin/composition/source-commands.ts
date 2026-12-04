import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import {
  createChangeEmploymentAvailabilityUseCase,
  createCreateEmploymentUseCase,
  createEndEmployment,
  createManagePrimaryEmploymentUseCase,
  createTransferEmploymentUseCase,
  createUpdateEmploymentUseCase,
} from "@backend/directory/employment/admin-commands";
import {
  createCreateOrganizationResponsibilityAssignmentUseCase,
  createManageOrganizationResponsibilityAssignmentLifecycleUseCase,
} from "@backend/directory/organization-responsibility/admin-commands";
import {
  type CreateUserDocumentInvalidationDeps,
  createUserDocumentInvalidation,
} from "@backend/documents/core/user/producer";
import { type bindResignationParticipants, createResignUser } from "@backend/identity/account-lifecycle/admin-commands";
import type { Database } from "@backend/platform/db";
import { type AfterCommitLoggerPort, createSourceUnitOfWork } from "@backend/platform/unit-of-work";

export function createAdminSourceCommandDependencies(options: {
  db: Database;
  logger: AfterCommitLoggerPort;
  jobProducer: CreateUserDocumentInvalidationDeps["jobProducer"];
  clock: CreateUserDocumentInvalidationDeps["clock"];
}): AdminSourceCommandDeps {
  const { db, logger, jobProducer, clock } = options;
  return {
    clock,
    uow: createSourceUnitOfWork(db, logger),
    async recordUserDocumentChanges(tx, changes) {
      await createUserDocumentInvalidation({
        db: tx.db,
        jobProducer,
        lifecycle: { afterCommit: tx.afterCommit, observability: tx.observability },
        clock,
      }).recordChanges(changes);
    },
  };
}

type ResignUserDeps = Parameters<typeof createResignUser>[0];

export function createAdminApiCommands(
  options: { source: AdminSourceCommandDeps } & Pick<
    ResignUserDeps,
    "sessionRevocation" | "subjectAccessLifecycle" | "userReader"
  >,
  bindResignation?: typeof bindResignationParticipants,
) {
  return {
    employment: {
      changeEmploymentAvailability: createChangeEmploymentAvailabilityUseCase(options.source),
      createEmployment: createCreateEmploymentUseCase(options.source),
      endEmployment: createEndEmployment(options.source),
      managePrimaryEmployment: createManagePrimaryEmploymentUseCase(options.source),
      resignUser: createResignUser(
        {
          ...options.source,
          userReader: options.userReader,
          sessionRevocation: options.sessionRevocation,
          subjectAccessLifecycle: options.subjectAccessLifecycle,
        },
        bindResignation,
      ),
      transferEmployment: createTransferEmploymentUseCase(options.source),
      updateEmployment: createUpdateEmploymentUseCase(options.source),
    },
    organizationResponsibility: {
      createAssignment: createCreateOrganizationResponsibilityAssignmentUseCase(options.source),
      manageAssignmentLifecycle: createManageOrganizationResponsibilityAssignmentLifecycleUseCase(options.source),
    },
  };
}

export type AdminApiCommands = ReturnType<typeof createAdminApiCommands>;
