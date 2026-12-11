import type {
  ChangeEmploymentAvailabilityUseCase,
  CreateEmploymentUseCase,
  EmploymentService,
  EndEmployment,
  ManagePrimaryEmploymentUseCase,
  ResignUser,
  TransferEmploymentUseCase,
  UpdateEmploymentUseCase,
} from "@backend/directory/employment/admin";
import {
  EmploymentAdminCreateDtoSchema,
  EmploymentAdminPaginationQueryDtoSchema,
  EmploymentResumeDtoSchema,
  EmploymentTransferDtoSchema,
  EmploymentUpdateDtoSchema,
} from "@backend/directory/employment/admin";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { z } from "zod";
import { toEmploymentDetailVo, toEmploymentVo } from "./employment.schema";

const idInput = z.object({ id: z.coerce.number().int().positive() });

export interface CreateEmploymentAdapterDeps {
  changeEmploymentAvailability: Pick<ChangeEmploymentAvailabilityUseCase, "execute">;
  createEmployment: Pick<CreateEmploymentUseCase, "execute">;
  endEmployment: Pick<EndEmployment, "execute">;
  employmentService: Pick<EmploymentService, "getEmploymentDetailByIdForAdmin" | "searchEmploymentsFuzzyForAdmin">;
  managePrimaryEmployment: Pick<ManagePrimaryEmploymentUseCase, "execute">;
  resignUser: Pick<ResignUser, "execute">;
  transferEmployment: Pick<TransferEmploymentUseCase, "execute">;
  updateEmployment: Pick<UpdateEmploymentUseCase, "execute">;
}

export function createEmploymentAdapter(deps: CreateEmploymentAdapterDeps) {
  const searchEmployment = defineAdminApiQueryOperation({
    operationId: "admin.employment.search",
    input: EmploymentAdminPaginationQueryDtoSchema,

    handler: async (input, { authorization }) => {
      const { result, ...rest } = await deps.employmentService.searchEmploymentsFuzzyForAdmin(
        input,
        authorization.employment(),
      );
      return {
        result: result.map((e) => toEmploymentVo(e)),
        ...rest,
      };
    },
  });

  const getEmployment = defineAdminApiQueryOperation({
    operationId: "admin.employment.detail",
    input: idInput,

    handler: async ({ id }, { authorization }) => {
      const employmentAuthorization = authorization.employment();
      const detail = await deps.employmentService.getEmploymentDetailByIdForAdmin(id, employmentAuthorization);
      return toEmploymentDetailVo(
        detail,
        employmentAuthorization.getAllowedActions({
          status: detail.status,
          isPrimary: detail.isPrimary,
          userStatus: detail.userStatus,
        }),
      );
    },
  });

  const createEmployment = defineAdminApiMutationOperation({
    operationId: "admin.employment.create",
    input: EmploymentAdminCreateDtoSchema,

    handler: (input, { authorization, auditContext }) =>
      deps.createEmployment.execute(
        {
          username: input.username,
          orgCode: input.orgCode ?? input.deptOrgCode!,
          expectedAncestorOrgCode: input.expectedAncestorOrgCode ?? input.companyOrgCode,
          posCode: input.posCode,
          isPrimary: input.isPrimary,
          startTime: input.startTime,
          endTime: input.endTime,
          description: input.description,
        },
        {
          authorization: authorization.employment(),
          auditContext,
        },
      ),
  });

  const updateEmployment = defineAdminApiMutationOperation({
    operationId: "admin.employment.update",
    input: z.object({
      id: z.coerce.number().int().positive(),
      data: EmploymentUpdateDtoSchema,
    }),

    handler: ({ id, data }, { authorization, auditContext }) =>
      deps.updateEmployment.execute(
        { employmentId: id, ...data },
        {
          auditContext,
          authorization: authorization.employment(),
        },
      ),
  });

  const pauseEmployment = defineAdminApiMutationOperation({
    operationId: "admin.employment.pause",
    input: idInput,

    handler: async ({ id }, { authorization, auditContext }) => {
      return deps.changeEmploymentAvailability.execute(
        {
          command: "pause",
          employmentId: id,
        },
        {
          authorization: authorization.employment(),
          auditContext,
        },
      );
    },
  });

  const resumeEmployment = defineAdminApiMutationOperation({
    operationId: "admin.employment.resume",
    input: z.object({
      id: z.coerce.number().int().positive(),
      expectedAncestorOrgCode: EmploymentResumeDtoSchema.shape.expectedAncestorOrgCode,
    }),

    handler: async ({ id, expectedAncestorOrgCode }, { authorization, auditContext }) => {
      return deps.changeEmploymentAvailability.execute(
        {
          command: "resume",
          employmentId: id,
          expectedAncestorOrgCode,
        },
        {
          authorization: authorization.employment(),
          auditContext,
        },
      );
    },
  });

  const endEmployment = defineAdminApiMutationOperation({
    operationId: "admin.employment.end",
    input: idInput,

    handler: async ({ id }, { authorization, auditContext }) => {
      return deps.endEmployment.execute(
        {
          employmentId: id,
        },
        {
          authorization: authorization.employment(),
          auditContext,
        },
      );
    },
  });

  const transferEmployment = defineAdminApiMutationOperation({
    operationId: "admin.employment.transfer",
    input: z.object({
      id: z.coerce.number().int().positive(),
      data: EmploymentTransferDtoSchema,
    }),

    handler: async ({ id, data }, { authorization, auditContext }) => {
      return deps.transferEmployment.execute(
        {
          employmentId: id,
          newOrgCode: data.newOrgCode,
          expectedAncestorOrgCode: data.expectedAncestorOrgCode,
          newPosCode: data.newPosCode,
          isPrimary: data.isPrimary,
          endTime: data.endTime,
          description: data.description,
        },
        {
          authorization: authorization.employment(),
          auditContext,
        },
      );
    },
  });

  const setPrimaryEmployment = defineAdminApiMutationOperation({
    operationId: "admin.employment.setPrimary",
    input: idInput,

    handler: async ({ id }, { authorization, auditContext }) => {
      return deps.managePrimaryEmployment.execute(
        {
          command: "set",
          employmentId: id,
        },
        {
          authorization: authorization.employment(),
          auditContext,
        },
      );
    },
  });

  const clearPrimaryEmployment = defineAdminApiMutationOperation({
    operationId: "admin.employment.clearPrimary",
    input: idInput,

    handler: async ({ id }, { authorization, auditContext }) => {
      return deps.managePrimaryEmployment.execute(
        {
          command: "clear",
          employmentId: id,
        },
        {
          authorization: authorization.employment(),
          auditContext,
        },
      );
    },
  });

  const resignUser = defineAdminApiMutationOperation({
    operationId: "admin.employment.resignUser",
    input: z.object({ username: z.string() }),

    handler: ({ username }, { authorization, auditContext }) =>
      deps.resignUser.execute(
        { username },
        {
          auditContext,
          authorization: authorization.user(),
        },
      ),
  });

  const employmentAdminRouter = router({
    search: searchEmployment.toTRPC(),
    detail: getEmployment.toTRPC(),
    create: createEmployment.toTRPC(),
    end: endEmployment.toTRPC(),
    update: updateEmployment.toTRPC(),
    pause: pauseEmployment.toTRPC(),
    resume: resumeEmployment.toTRPC(),
    transfer: transferEmployment.toTRPC(),
    setPrimary: setPrimaryEmployment.toTRPC(),
    clearPrimary: clearPrimaryEmployment.toTRPC(),
    resignUser: resignUser.toTRPC(),
  });

  return {
    employmentAdminRouter,
  };
}

export type EmploymentAdapter = ReturnType<typeof createEmploymentAdapter>;
