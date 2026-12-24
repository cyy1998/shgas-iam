import type { PositionCommands, PositionQueries } from "@backend/directory/position/admin";
import {
  PositionCreateDtoSchema,
  PositionPaginationQueryDtoSchema,
  PositionUpdateDtoSchema,
} from "@backend/directory/position/admin";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { paginate } from "@backend/surfaces/admin/lib/pagination/paginate";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { PositionStatus } from "@iam/contracts-core";
import { z } from "zod";
import { toPositionMemberCountVo, toPositionVo } from "./position.schema";

export interface CreatePositionAdapterDeps {
  positionService: PositionCommands & PositionQueries;
}

export function createPositionAdapter(deps: CreatePositionAdapterDeps) {
  const searchPosition = defineAdminApiQueryOperation({
    operationId: "admin.position.search",
    input: PositionPaginationQueryDtoSchema,

    handler: async (input) => {
      const positions = await deps.positionService.searchPositionsFuzzy(input);
      const vos = positions.map((p) => toPositionVo(p));
      return paginate(vos, input);
    },
  });

  const getPosition = defineAdminApiQueryOperation({
    operationId: "admin.position.detail",
    input: z.object({ posCode: z.string() }),

    handler: async ({ posCode }, { authorization }) =>
      toPositionMemberCountVo(await deps.positionService.getPositionDetailByCode(posCode, authorization.isFullAdmin)),
  });

  const createPosition = defineAdminApiMutationOperation({
    operationId: "admin.position.create",
    input: PositionCreateDtoSchema,

    handler: (input, { auditContext }) => deps.positionService.setPosition(input, auditContext),
  });

  const updatePosition = defineAdminApiMutationOperation({
    operationId: "admin.position.update",
    input: z.object({
      posCode: z.string(),
      data: PositionUpdateDtoSchema,
    }),

    handler: ({ posCode, data }, { auditContext }) => deps.positionService.updatePosition(posCode, data, auditContext),
  });

  const updatePositionStatus = defineAdminApiMutationOperation({
    operationId: "admin.position.updateStatus",
    input: z.object({
      posCode: z.string(),
      status: z.enum(PositionStatus),
    }),

    handler: ({ posCode, status }, { auditContext }) =>
      deps.positionService.updatePositionStatus(posCode, status, auditContext),
  });

  const deletionTarget = z.strictObject({ posCode: z.string().min(1), targetId: z.int().positive() });
  const previewDelete = defineAdminApiQueryOperation({
    operationId: "admin.position.previewDelete",
    input: deletionTarget,
    noStore: true,
    handler: (input, { authorization }) => deps.positionService.previewDelete(input, authorization),
  });
  const confirmDelete = defineAdminApiMutationOperation({
    operationId: "admin.position.confirmDelete",
    input: deletionTarget.extend({ version: z.string().regex(/^[a-f0-9]{64}$/) }),
    handler: (input, { authorization, auditContext }) =>
      deps.positionService.confirmDelete(input, auditContext, authorization),
  });

  const deletePosition = defineAdminApiMutationOperation({
    operationId: "admin.position.delete",
    input: z.object({ posCode: z.string() }),

    handler: ({ posCode }, { auditContext }) => deps.positionService.deletePosition(posCode, auditContext),
  });

  const positionAdminRouter = router({
    search: searchPosition,
    detail: getPosition,
    create: createPosition,
    update: updatePosition,
    updateStatus: updatePositionStatus,
    previewDelete,
    confirmDelete,
    delete: deletePosition,
  });

  return {
    positionAdminRouter,
  };
}

export type PositionAdapter = ReturnType<typeof createPositionAdapter>;
