import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createChangeEmploymentAvailabilityUseCase } from "@backend/surfaces/admin/use-cases/employment/change-employment-availability/change-employment-availability.use-case";
import { createCreateEmploymentUseCase } from "@backend/surfaces/admin/use-cases/employment/create-employment/create-employment.use-case";
import type { EndEmploymentClockPort } from "@backend/surfaces/admin/use-cases/employment/end-employment/end-employment.port";
import { createEndEmploymentUseCase } from "@backend/surfaces/admin/use-cases/employment/end-employment/end-employment.use-case";
import { createManagePrimaryEmploymentUseCase } from "@backend/surfaces/admin/use-cases/employment/manage-primary-employment/manage-primary-employment.use-case";
import type {
  ResignUserSessionRevocationPort,
  ResignUserUseCaseDeps,
} from "@backend/surfaces/admin/use-cases/employment/resign-user/resign-user.port";
import { createResignUserUseCase } from "@backend/surfaces/admin/use-cases/employment/resign-user/resign-user.use-case";
import { createTransferEmploymentUseCase } from "@backend/surfaces/admin/use-cases/employment/transfer-employment/transfer-employment.use-case";
import { createUpdateEmploymentUseCase } from "@backend/surfaces/admin/use-cases/employment/update-employment/update-employment.use-case";
import { createCreateOrganizationResponsibilityAssignmentUseCase } from "@backend/surfaces/admin/use-cases/organization-responsibility/create-assignment/create-assignment.use-case";
import { createManageOrganizationResponsibilityAssignmentLifecycleUseCase } from "@backend/surfaces/admin/use-cases/organization-responsibility/manage-assignment-lifecycle/manage-assignment-lifecycle.use-case";
import type { createAdminApiUnitOfWork } from "../tx";

type AdminApiUnitOfWork = ReturnType<typeof createAdminApiUnitOfWork>;

export interface CreateAdminApiUseCasesOptions {
  clock: EndEmploymentClockPort;
  sessionRevocation: ResignUserSessionRevocationPort;
  subjectAccessLifecycle: ResignUserUseCaseDeps["subjectAccessLifecycle"];
  unitOfWork: AdminApiUnitOfWork;
  userReader: ResignUserUseCaseDeps["userReader"];
}

export function createAdminApiUseCases(options: CreateAdminApiUseCasesOptions) {
  const changeEmploymentAvailability = createChangeEmploymentAvailabilityUseCase({
    clock: options.clock,
    uow: mapUnitOfWork(options.unitOfWork, (tx) => ({
      employmentStore: tx.repositories.employment,
      organizationReader: tx.repositories.organization,
      auditLogWriter: tx.auditService,
      responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });

  const createEmployment = createCreateEmploymentUseCase({
    clock: options.clock,
    uow: mapUnitOfWork(options.unitOfWork, (tx) => ({
      employmentStore: tx.repositories.employment,
      organizationReader: tx.repositories.organization,
      positionReader: tx.repositories.position,
      userReader: tx.repositories.user,
      auditLogWriter: tx.auditService,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });

  const endEmployment = createEndEmploymentUseCase({
    clock: options.clock,
    uow: mapUnitOfWork(options.unitOfWork, (tx) => ({
      employmentStore: tx.repositories.employment,
      auditLogWriter: tx.auditService,
      responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });

  const managePrimaryEmployment = createManagePrimaryEmploymentUseCase({
    uow: mapUnitOfWork(options.unitOfWork, (tx) => ({
      employmentStore: tx.repositories.employment,
      auditLogWriter: tx.auditService,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });

  const transferEmployment = createTransferEmploymentUseCase({
    clock: options.clock,
    uow: mapUnitOfWork(options.unitOfWork, (tx) => ({
      employmentStore: tx.repositories.employment,
      organizationReader: tx.repositories.organization,
      positionReader: tx.repositories.position,
      userReader: tx.repositories.user,
      auditLogWriter: tx.auditService,
      responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });

  const updateEmployment = createUpdateEmploymentUseCase({
    clock: options.clock,
    uow: mapUnitOfWork(options.unitOfWork, (tx) => ({
      employmentStore: tx.repositories.employment,
      auditLogWriter: tx.auditService,
      responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });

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

  const createOrganizationResponsibilityAssignment = createCreateOrganizationResponsibilityAssignmentUseCase({
    clock: options.clock,
    uow: mapUnitOfWork(options.unitOfWork, (tx) => ({
      assignmentStore: tx.repositories.organizationResponsibility,
      auditLogWriter: tx.auditService,
      employmentReader: tx.repositories.organizationResponsibility,
      organizationReader: tx.repositories.organizationResponsibility,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });
  const manageOrganizationResponsibilityAssignmentLifecycle =
    createManageOrganizationResponsibilityAssignmentLifecycleUseCase({
      clock: options.clock,
      uow: mapUnitOfWork(options.unitOfWork, (tx) => ({
        assignmentStore: tx.repositories.organizationResponsibility,
        auditLogWriter: tx.auditService,
        userDocumentInvalidation: tx.userDocumentInvalidation,
      })),
    });

  return {
    employment: {
      changeEmploymentAvailability,
      createEmployment,
      endEmployment,
      managePrimaryEmployment,
      resignUser,
      transferEmployment,
      updateEmployment,
    },
    organizationResponsibility: {
      createAssignment: createOrganizationResponsibilityAssignment,
      manageAssignmentLifecycle: manageOrganizationResponsibilityAssignmentLifecycle,
    },
  };
}

export type AdminApiUseCases = ReturnType<typeof createAdminApiUseCases>;
