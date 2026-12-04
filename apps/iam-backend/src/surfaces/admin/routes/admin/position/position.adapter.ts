import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { paginate } from "@backend/surfaces/admin/lib/pagination/paginate";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { authorizeAdminOperationForContext } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.context";
import { resolveAdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import {
  PositionCreateDtoSchema,
  PositionPaginationQueryDtoSchema,
  PositionUpdateDtoSchema,
} from "@backend/surfaces/admin/services/position/position.schema";
import type { PositionService } from "@backend/surfaces/admin/services/position/position.service";
import { PositionStatus } from "@iam/contracts-core";
import { z } from "zod";
import { toPositionMemberCountVo, toPositionVo } from "./position.schema";

export interface CreatePositionAdapterDeps {
  positionService: Pick<
    PositionService,
    | "deletePosition"
    | "getPositionDetailByCode"
    | "searchPositionsFuzzy"
    | "setPosition"
    | "updatePosition"
    | "updatePositionStatus"
  >;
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

    handler: async ({ posCode }, { hono }) => {
      const authorization = await authorizeAdminOperationForContext(hono, {
        operationId: "admin.position.detail",
        operationInput: undefined,
      });
      return toPositionMemberCountVo(
        await deps.positionService.getPositionDetailByCode(posCode, authorization.hrAdministrationScope === null),
      );
    },
  });

  const createPosition = defineAdminApiMutationOperation({
    operationId: "admin.position.create",
    input: PositionCreateDtoSchema,

    handler: (input, context) => deps.positionService.setPosition(input, resolveAdminAuditContext(context)),
  });

  const updatePosition = defineAdminApiMutationOperation({
    operationId: "admin.position.update",
    input: z.object({
      posCode: z.string(),
      data: PositionUpdateDtoSchema,
    }),

    handler: ({ posCode, data }, context) =>
      deps.positionService.updatePosition(posCode, data, resolveAdminAuditContext(context)),
  });

  const updatePositionStatus = defineAdminApiMutationOperation({
    operationId: "admin.position.updateStatus",
    input: z.object({
      posCode: z.string(),
      status: z.enum(PositionStatus),
    }),

    handler: ({ posCode, status }, context) =>
      deps.positionService.updatePositionStatus(posCode, status, resolveAdminAuditContext(context)),
  });

  const deletePosition = defineAdminApiMutationOperation({
    operationId: "admin.position.delete",
    input: z.object({ posCode: z.string() }),

    handler: ({ posCode }, context) => deps.positionService.deletePosition(posCode, resolveAdminAuditContext(context)),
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
