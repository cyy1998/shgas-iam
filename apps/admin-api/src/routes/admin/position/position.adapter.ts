import { defineAdminApiMutationOperation, defineAdminApiQueryOperation } from "@admin-api/lib/admin-api-adapter";
import { paginate } from "@admin-api/lib/pagination/paginate";
import { router } from "@admin-api/lib/trpc";
import { authorizeAdminOperationForContext } from "@admin-api/services/admin-authorization/admin-authorization.context";
import { resolveAdminAuditContext } from "@admin-api/services/audit/audit.context";
import {
  PositionCreateDtoSchema,
  PositionPaginationQueryDtoSchema,
  PositionUpdateDtoSchema,
} from "@admin-api/services/position/position.schema";
import type { PositionService } from "@admin-api/services/position/position.service";
import type { AdminRouteHandler } from "@admin-api/types/lib";
import { PositionStatus } from "@iam/contracts-core";
import { z } from "zod";
import type * as routes from "./position.routes";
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
    restInput: (c) => c.req.valid("json") as z.infer<typeof PositionPaginationQueryDtoSchema>,
    handler: async (input) => {
      const positions = await deps.positionService.searchPositionsFuzzy(input);
      const vos = positions.map((p) => toPositionVo(p));
      return paginate(vos, input);
    },
  });

  const getPosition = defineAdminApiQueryOperation({
    operationId: "admin.position.detail",
    input: z.object({ posCode: z.string() }),
    restInput: (c) => c.req.valid("param") as { posCode: string },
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
    restInput: (c) => c.req.valid("json") as z.infer<typeof PositionCreateDtoSchema>,
    handler: (input, context) => deps.positionService.setPosition(input, resolveAdminAuditContext(context)),
  });

  const updatePosition = defineAdminApiMutationOperation({
    operationId: "admin.position.update",
    input: z.object({
      posCode: z.string(),
      data: PositionUpdateDtoSchema,
    }),
    restInput: (c) => ({
      posCode: (c.req.valid("param") as { posCode: string }).posCode,
      data: c.req.valid("json") as z.infer<typeof PositionUpdateDtoSchema>,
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
    restInput: (c) => ({
      posCode: (c.req.valid("param") as { posCode: string }).posCode,
      status: (c.req.valid("json") as { status: PositionStatus }).status,
    }),
    handler: ({ posCode, status }, context) =>
      deps.positionService.updatePositionStatus(posCode, status, resolveAdminAuditContext(context)),
  });

  const deletePosition = defineAdminApiMutationOperation({
    operationId: "admin.position.delete",
    input: z.object({ posCode: z.string() }),
    restInput: (c) => c.req.valid("param") as { posCode: string },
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
    positionCreate: createPosition.toHandler<AdminRouteHandler<typeof routes.positionCreate>>(),
    positionDelete: deletePosition.toHandler<AdminRouteHandler<typeof routes.positionDelete>>(),
    positionDetail: getPosition.toHandler<AdminRouteHandler<typeof routes.positionDetail>>(),
    positionsSearch: searchPosition.toHandler<AdminRouteHandler<typeof routes.positionsSearch>>(),
    positionStatusUpdate: updatePositionStatus.toHandler<AdminRouteHandler<typeof routes.positionStatusUpdate>>(),
    positionUpdate: updatePosition.toHandler<AdminRouteHandler<typeof routes.positionUpdate>>(),
  };
}

export type PositionAdapter = ReturnType<typeof createPositionAdapter>;
