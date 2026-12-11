import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import { createChangeEmploymentAvailabilityUseCase } from "./internal/availability";
import { createCreateEmploymentUseCase } from "./internal/create";
import { createEndEmployment } from "./internal/end";
import { bindEmploymentParticipants } from "./internal/participants";
import { createManagePrimaryEmploymentUseCase } from "./internal/primary";
import { createResignUser } from "./internal/resign";
import { createTransferEmploymentUseCase } from "./internal/transfer";
import { createUpdateEmploymentUseCase } from "./internal/update";

export type { ChangeEmploymentAvailabilityUseCase } from "./internal/availability";
export type { CreateEmploymentUseCase } from "./internal/create";
export type { EndEmployment } from "./internal/end";
export { bindEmploymentParticipants, type EmploymentParticipants } from "./internal/participants";
export type { ManagePrimaryEmploymentUseCase } from "./internal/primary";
export type { ResignUser } from "./internal/resign";
export type { TransferEmploymentUseCase } from "./internal/transfer";
export type { UpdateEmploymentUseCase } from "./internal/update";

export function createAdminEmploymentCommands(
  {
    source,
    ...resignation
  }: Pick<Parameters<typeof createResignUser>[0], "sessionRevocation" | "invalidateSubjectAccess" | "userReader"> & {
    source: AdminSourceCommandDeps;
  },
  bind = bindEmploymentParticipants,
) {
  return {
    changeEmploymentAvailability: createChangeEmploymentAvailabilityUseCase(source, bind),
    createEmployment: createCreateEmploymentUseCase(source, bind),
    endEmployment: createEndEmployment(source, bind),
    managePrimaryEmployment: createManagePrimaryEmploymentUseCase(source, bind),
    resignUser: createResignUser({ ...source, ...resignation }, bind),
    transferEmployment: createTransferEmploymentUseCase(source, bind),
    updateEmployment: createUpdateEmploymentUseCase(source, bind),
  };
}
