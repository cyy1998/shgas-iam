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

  const deletePosition = defineAdminApiMutationOperation({
    operationId: "admin.position.delete",
    input: z.object({ posCode: z.string() }),

    handler: ({ posCode }, { auditContext }) => deps.positionService.deletePosition(posCode, auditContext),
  });

  const positionAdminRouter = router({
    search: searchPosition.toTRPC(),
    detail: getPosition.toTRPC(),
    create: createPosition.toTRPC(),
    update: updatePosition.toTRPC(),
    updateStatus: updatePositionStatus.toTRPC(),
    delete: deletePosition.toTRPC(),
  });

  return {
    positionAdminRouter,
  };
}

export type PositionAdapter = ReturnType<typeof createPositionAdapter>;
