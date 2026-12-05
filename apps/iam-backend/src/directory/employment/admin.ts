import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import {
  type bindResignationParticipants,
  createChangeEmploymentAvailabilityUseCase,
  createCreateEmploymentUseCase,
  createEndEmployment,
  createManagePrimaryEmploymentUseCase,
  createResignUser,
  createTransferEmploymentUseCase,
  createUpdateEmploymentUseCase,
} from "./admin-commands";

export {
  bindChangeEmploymentAvailabilityParticipants,
  bindCreateEmploymentParticipants,
  bindEndEmploymentParticipants,
  bindManagePrimaryEmploymentParticipants,
  bindResignationParticipants,
  bindTransferEmploymentParticipants,
  bindUpdateEmploymentParticipants,
  type ChangeEmploymentAvailabilityUseCase,
  type CreateEmploymentUseCase,
  createChangeEmploymentAvailabilityUseCase,
  createCreateEmploymentUseCase,
  createEndEmployment,
  createManagePrimaryEmploymentUseCase,
  createTransferEmploymentUseCase,
  createUpdateEmploymentUseCase,
  type EndEmployment,
  type ManagePrimaryEmploymentUseCase,
  type ResignUser,
  type TransferEmploymentUseCase,
  type UpdateEmploymentUseCase,
} from "./admin-commands";
export { createEmploymentRepository, createEmploymentService, type EmploymentService } from "./admin-queries";
export {
  EmploymentAdminCreateDtoSchema,
  EmploymentAdminPaginationQueryDtoSchema,
  EmploymentDetailDtoSchema,
  EmploymentDtoSchema,
  EmploymentResumeDtoSchema,
  EmploymentTransferDtoSchema,
  EmploymentUpdateDtoSchema,
} from "./admin-schema";

export function createAdminEmploymentCommands(
  {
    source,
    ...resignation
  }: Pick<Parameters<typeof createResignUser>[0], "sessionRevocation" | "invalidateSubjectAccess" | "userReader"> & {
    source: AdminSourceCommandDeps;
  },
  bindResignation?: typeof bindResignationParticipants,
) {
  return {
    changeEmploymentAvailability: createChangeEmploymentAvailabilityUseCase(source),
    createEmployment: createCreateEmploymentUseCase(source),
    endEmployment: createEndEmployment(source),
    managePrimaryEmployment: createManagePrimaryEmploymentUseCase(source),
    resignUser: createResignUser({ ...source, ...resignation }, bindResignation),
    transferEmployment: createTransferEmploymentUseCase(source),
    updateEmployment: createUpdateEmploymentUseCase(source),
  };
}
