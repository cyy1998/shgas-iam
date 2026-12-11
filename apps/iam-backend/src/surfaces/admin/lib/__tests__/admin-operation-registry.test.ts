import { expect, test } from "bun:test";
import { ADMIN_OPERATION_REGISTRY } from "@backend/directory/authorization/admin";
import { createAdminApiRouteComposition } from "@backend/surfaces/admin/bootstrap";
import { createAdminTrpcOperationSurface } from "@backend/surfaces/admin/lib/admin-trpc-operation.surface";
import { testAdminAuthorizationPolicy } from "@backend/surfaces/admin/testing/admin-authorization";

function createProductionMountedSurfaces() {
  return createAdminApiRouteComposition({
    auditService: {},
    authorizationPolicy: testAdminAuthorizationPolicy,
    runtime: { random: {} },
    services: {
      client: {},
      delegation: {},
      clientSso: {},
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

  expect(procedureIds).toHaveLength(Object.keys(ADMIN_OPERATION_REGISTRY).length);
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
