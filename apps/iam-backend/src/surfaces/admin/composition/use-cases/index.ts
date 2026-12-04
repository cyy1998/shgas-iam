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
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import type {
  ResignUserSessionRevocationPort,
  ResignUserUseCaseDeps,
} from "@backend/surfaces/admin/use-cases/employment/resign-user/resign-user.port";
import { createResignUserUseCase } from "@backend/surfaces/admin/use-cases/employment/resign-user/resign-user.use-case";
import type { createAdminApiUnitOfWork } from "../tx";

type AdminApiUnitOfWork = ReturnType<typeof createAdminApiUnitOfWork>;

export interface CreateAdminApiUseCasesOptions {
  clock: { nowDate: () => Date };
  source: AdminSourceCommandDeps;
  sessionRevocation: ResignUserSessionRevocationPort;
  subjectAccessLifecycle: ResignUserUseCaseDeps["subjectAccessLifecycle"];
  unitOfWork: AdminApiUnitOfWork;
  userReader: ResignUserUseCaseDeps["userReader"];
}

export function createAdminApiUseCases(options: CreateAdminApiUseCasesOptions) {
  const resignUser = createResignUserUseCase({
    clock: options.clock,
    sessionRevocation: options.sessionRevocation,
    subjectAccessLifecycle: options.subjectAccessLifecycle,
    uow: mapUnitOfWork(options.unitOfWork, (tx) => ({
      auditLogWriter: tx.auditService,
      employmentStore: tx.repositories.employment,
      responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
      subjectAccessMutation: tx.subjectAccessMutation,
      userDocumentInvalidation: tx.userDocumentInvalidation,
      userStore: tx.repositories.user,
    })),
    userReader: options.userReader,
  });

  return {
    employment: {
      changeEmploymentAvailability: createChangeEmploymentAvailabilityUseCase(options.source),
      createEmployment: createCreateEmploymentUseCase(options.source),
      endEmployment: createEndEmployment(options.source),
      managePrimaryEmployment: createManagePrimaryEmploymentUseCase(options.source),
      resignUser,
      transferEmployment: createTransferEmploymentUseCase(options.source),
      updateEmployment: createUpdateEmploymentUseCase(options.source),
    },
    organizationResponsibility: {
      createAssignment: createCreateOrganizationResponsibilityAssignmentUseCase(options.source),
      manageAssignmentLifecycle: createManageOrganizationResponsibilityAssignmentLifecycleUseCase(options.source),
    },
  };
}

export type AdminApiUseCases = ReturnType<typeof createAdminApiUseCases>;
