import type { AdminOperationId } from "@backend/directory/authorization/admin";
import { ADMIN_OPERATION_REGISTRY } from "@backend/directory/authorization/admin";
import { getAdminOperationId } from "@backend/surfaces/admin/lib/admin-api-adapter";

interface AdminTrpcProcedure {
  operationId: AdminOperationId;
  path: string;
}

interface TrpcRouterLike {
  _def: {
    procedures: Record<string, unknown>;
  };
}

export function createAdminTrpcOperationSurface(appRouter: TrpcRouterLike) {
  const procedures: AdminTrpcProcedure[] = [];
  for (const [path, procedure] of Object.entries(appRouter._def.procedures)) {
    const operationId = getAdminOperationId(procedure);
    if (operationId === null || operationId !== path) {
      throw new Error(`Admin tRPC procedure ${path} must have the matching classified operation`);
    }
    procedures.push({ operationId, path });
  }

  const expectedOperationIds = Object.keys(ADMIN_OPERATION_REGISTRY).sort();
  const mountedOperationIds = procedures.map((procedure) => procedure.operationId).sort();
  if (mountedOperationIds.join("\n") !== expectedOperationIds.join("\n")) {
    throw new Error("Admin tRPC mounted operations must exactly match the closed registry");
  }

  return { procedures };
}
