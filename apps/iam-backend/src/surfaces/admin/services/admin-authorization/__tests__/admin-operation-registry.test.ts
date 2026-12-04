import { expect, test } from "bun:test";
import { createAdminApiRouteComposition } from "@backend/surfaces/admin/composition/routes";
import { ADMIN_OPERATION_REGISTRY } from "@backend/surfaces/admin/services/admin-authorization/admin-operation.registry";
import { createAdminTrpcOperationSurface } from "@backend/surfaces/admin/services/admin-authorization/admin-trpc-operation.surface";

function createProductionMountedSurfaces() {
  return createAdminApiRouteComposition({
    auditService: {},
    runtime: { random: {} },
    services: {
      client: {},
      delegation: {},
      clientSso: { service: {} },
      employment: {},
      organization: {},
      organizationResponsibility: {},
      position: {},
      role: {},
      sessionManagement: {},
      user: {},
    },
    useCases: {
      employment: {
        changeEmploymentAvailability: {},
        createEmployment: {},
        endEmployment: {},
        managePrimaryEmployment: {},
        resignUser: {},
        transferEmployment: {},
      },
      organizationResponsibility: {
        createAssignment: {},
        manageAssignmentLifecycle: {},
      },
    },
  } as never);
}

test("classifies every production-mounted Admin tRPC procedure", () => {
  const { trpcOperationSurface } = createProductionMountedSurfaces();
  const procedureIds = trpcOperationSurface.procedures.map((procedure) => procedure.operationId);

  expect(procedureIds).toHaveLength(86);
  expect([...new Set<string>(procedureIds)].sort()).toEqual(Object.keys(ADMIN_OPERATION_REGISTRY).sort());
});

test("fails closed when the production app router gains an unclassified sibling procedure", () => {
  const { appRouter } = createProductionMountedSurfaces();

  expect(() =>
    createAdminTrpcOperationSurface({
      _def: {
        procedures: {
          ...appRouter._def.procedures,
          "reports.export": {},
        },
      },
    }),
  ).toThrow("Admin tRPC procedure reports.export must have the matching classified operation");
});
