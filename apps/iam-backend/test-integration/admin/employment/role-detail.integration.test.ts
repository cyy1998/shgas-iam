import { expect, mock, test } from "bun:test";
import { createRoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import type { SubjectAccessMutationReceipt, SubjectAccessTransitionTarget } from "@backend/identity/subject-access";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedClient,
  seedEmployment,
  seedOrganization,
  seedPosition,
  seedRole,
  seedRoleAssignment,
  seedUser,
} from "@backend/platform/db/testing/seed";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createAdminApiRepositories } from "@backend/surfaces/admin/composition/repositories";
import { createAdminApiUnitOfWork } from "@backend/surfaces/admin/composition/tx";
import { createRoleAdapter } from "@backend/surfaces/admin/routes/admin/role/role.adapter";
import { createUserAdapter } from "@backend/surfaces/admin/routes/admin/user/user.adapter";
import { createAdminAuthorizationPolicy } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.policy";
import { createHrAdministrationScopeResolver } from "@backend/surfaces/admin/services/admin-authorization/hr-administration-scope.resolver";
import { createEmploymentService } from "@backend/surfaces/admin/services/employment/employment.service";
import { createRoleService } from "@backend/surfaces/admin/services/role/role.service";
import type {
  AdminUserServiceDeps,
  AdminUserTransactionPorts,
} from "@backend/surfaces/admin/services/user/user.service";
import { createUserService } from "@backend/surfaces/admin/services/user/user.service";
import {
  mountAdminRpc,
  readAdminResult,
  requestAdminMutation,
  requestAdminQuery,
} from "@backend/surfaces/admin/testing/admin-rpc";
import {
  EmploymentStatus,
  RoleAssignmentTargetType,
  RoleKind,
  RoleStatus,
  RoleType,
  UserType,
} from "@iam/contracts-core";
import { Hono } from "hono";

const getHarness = useDrizzlePostgresTestHarness();

test("User and Employment details preserve effective roles with the current complete response shape", async () => {
  const seeded = await seedRoleDetailGraph();
  const { employmentService, userService } = createSubjects();
  const employmentDetail = await employmentService.getEmploymentDetailByIdForAdmin(seeded.employmentId);
  const userDetail = await userService.getUserDetailByUsernameForAdmin("role-holder");
  const userEmploymentDetail = userDetail.employments.find((item) => item.id === seeded.employmentId)!;
  const employmentFields = [
    "id",
    "userId",
    "orgId",
    "posId",
    "isPrimary",
    "status",
    "startTime",
    "endTime",
    "description",
    "isDelete",
    "createTime",
    "updateTime",
    "user",
    "position",
    "organization",
    "roles",
    "roleNames",
  ];
  expect(Object.keys(employmentDetail).sort()).toEqual([...employmentFields, "userStatus"].sort());
  expect(Object.keys(userEmploymentDetail).sort()).toEqual(employmentFields.sort());
  expect(Object.keys(userDetail).sort()).toEqual(
    [
      "id",
      "username",
      "wxId",
      "name",
      "mobile",
      "userType",
      "orderNum",
      "status",
      "isDelete",
      "createTime",
      "updateTime",
      "employments",
      "roles",
      "roleNames",
    ].sort(),
  );
  for (const detail of [employmentDetail, userEmploymentDetail, userDetail]) {
    expect([...detail.roles].sort()).toEqual(["ROLE:FIRST", "ROLE:SECOND", "global:reviewer"]);
    expect(detail.roleNames).toEqual({
      "ROLE:FIRST": "First role",
      "ROLE:SECOND": "Second role",
      "global:reviewer": "Reviewer",
    });
  }
});

test("inherited Admin roles change later requests and HR scope follows only the carrier employment", async () => {
  const { employmentId, organizationId, positionId, reviewerRoleId } = await seedRoleDetailGraph(false);
  const adminClient = await seedClient(getHarness().db, {
    clientCode: "iam-admin",
    clientName: "Admin",
    clientSecret: "synthetic",
    extAttributes: {},
  });
  const hr = await seedUser(getHarness().db, { username: "hr", name: "HR" });
  const hrEmployment = await seedEmployment(getHarness().db, {
    userId: hr.id,
    orgId: organizationId,
    posId: positionId,
    startTime: "2026-01-01",
  });
  const otherOrg = await seedOrganization(getHarness().db, { orgCode: "OTHER", orgName: "Other organization" });
  await seedEmployment(getHarness().db, {
    userId: hr.id,
    orgId: otherOrg.id,
    posId: positionId,
    startTime: "2026-01-01",
  });
  const hrRole = await seedRole(getHarness().db, {
    roleType: RoleType.Client,
    roleCode: "iam:hr-admin",
    roleName: "HR administrator",
    clientId: adminClient.id,
  });
  const fullRole = await seedRole(getHarness().db, {
    roleType: RoleType.Client,
    roleCode: "iam:admin",
    roleName: "Full administrator",
    clientId: adminClient.id,
  });
  const { employmentService, userService, roleService } = createSubjects();
  await roleService.updateRole("ROLE:FIRST", { inclusions: { addRoleIds: [reviewerRoleId], removeRoleIds: [] } });
  const duty = await roleService.createRole({
    roleCode: "role-detail:hr-duties",
    roleName: "HR duties",
    roleKind: RoleKind.Composite,
    clientCode: "role-detail",
    status: RoleStatus.Enable,
  });
  await seedRoleAssignment(getHarness().db, {
    roleId: duty.result.id,
    targetType: RoleAssignmentTargetType.Employment,
    targetId: hrEmployment.id,
  });

  const hrAdministrationScopeResolver = createHrAdministrationScopeResolver({
    db: getHarness().db,
    roleAssignmentResolver: createRoleAssignmentResolver(getHarness().db),
  });
  const policy = createAdminAuthorizationPolicy({ hrAdministrationScopeResolver, logger: { warn: mock() } });
  const actor = async () => {
    const user = await userService.getUserDetailByUsernameForAdmin("hr");
    return { userId: user.id, username: user.username, roles: user.roles };
  };
  const app = new Hono<{
    Variables: {
      adminAuthorizationPolicy: typeof policy;
      userId: number;
      username: string;
      userDetailDto: { roles: string[] };
    };
  }>();
  app.use("*", async (context, next) => {
    context.set("adminAuthorizationPolicy", policy);
    const current = await actor();
    context.set("userId", current.userId);
    context.set("username", current.username);
    context.set("userDetailDto", { roles: current.roles });
    await next();
  });
  app.onError(createErrorHandler({ error: mock(), warn: mock(), info: mock() }));
  mountAdminRpc(app, {
    user: createUserAdapter({ userService, random: { password: () => "unused" } }).userAdminRouter,
    role: createRoleAdapter({ roleService }).roleAdminRouter,
  });
  const userDetailRequest = () => requestAdminQuery(app, "admin.user.detail", { username: "role-holder" });
  const updateAsActor = () =>
    requestAdminMutation(app, "admin.role.update", {
      roleCode: "ROLE:FIRST",
      data: { roleName: "Updated by inherited administrator" },
    });
  const patchDuty = (addRoleIds: number[], removeRoleIds: number[] = []) =>
    roleService.updateRole(duty.result.roleCode, { inclusions: { addRoleIds, removeRoleIds } });

  expect((await userDetailRequest()).status).toBe(403);
  await patchDuty([hrRole.id]);
  const authorization = await policy.getEmploymentAuthorization(await actor());
  expect(authorization).toMatchObject({ kind: "scoped", organizationIds: [organizationId] });
  const employmentDetail = await employmentService.getEmploymentDetailByIdForAdmin(employmentId, authorization);
  expect(employmentDetail.roleNames).toHaveProperty("global:reviewer", "Reviewer");
  const user = await userDetailRequest();
  expect(user.status).toBe(200);
  expect(await readAdminResult(user)).toMatchObject({
    roleNames: { "global:reviewer": "Reviewer" },
    employments: [expect.objectContaining({ id: employmentId, roles: expect.arrayContaining(["global:reviewer"]) })],
  });
  expect((await updateAsActor()).status).toBe(403);
  await patchDuty([fullRole.id]);
  expect((await updateAsActor()).status).toBe(200);
  await patchDuty([], [fullRole.id]);
  expect((await updateAsActor()).status).toBe(403);
  await patchDuty([], [hrRole.id]);
  expect((await userDetailRequest()).status).toBe(403);

  const [ancestor, bridge] = await Promise.all(
    ["ancestor", "bridge"].map((suffix) =>
      roleService.createRole({
        roleCode: `role-detail:${suffix}`,
        roleName: suffix,
        roleKind: RoleKind.Composite,
        clientCode: "role-detail",
        status: RoleStatus.Enable,
      }),
    ),
  );
  await patchDuty([ancestor!.result.id]);
  await roleService.updateRole(ancestor!.result.roleCode, {
    inclusions: { addRoleIds: [bridge!.result.id], removeRoleIds: [] },
  });
  await roleService.updateRole(bridge!.result.roleCode, {
    inclusions: { addRoleIds: [fullRole.id], removeRoleIds: [] },
  });
  expect((await updateAsActor()).status).toBe(200);
  await roleService.deleteRole(bridge!.result.roleCode);
  expect((await updateAsActor()).status).toBe(403);
});

function createSubjects() {
  const repositories = createAdminApiRepositories(getHarness().db);
  const roleAssignmentResolver = createRoleAssignmentResolver(getHarness().db);
  const unitOfWork = createAdminApiUnitOfWork({
    db: getHarness().db,
    logger: { error: mock(() => undefined), warn: mock(() => undefined) },
    organizationDocumentJobProducer: {
      async enqueueOutboxEntries() {
        return { enqueued: 0 };
      },
    },
    userDocumentJobProducer: {
      enqueueOutboxEntries: mock(async () => ({ enqueued: 0, jobIds: [] })),
    } as never,
    clock: { nowDate: () => new Date("2026-09-22T00:00:00Z") },
  });
  const employmentService = createEmploymentService({
    employmentRepository: repositories.employment,
    roleAssignmentResolver,
    roleRepository: repositories.role,
  });
  const subjectAccessLifecycle: AdminUserServiceDeps["subjectAccessLifecycle"] = {
    async run() {
      throw new Error("Subject Access lifecycle is not used by detail queries");
    },
  };
  const userService = createUserService({
    userRepository: repositories.user,
    customAttributeDefinitions: repositories.customAttribute,
    employmentRepository: repositories.employment,
    roleAssignmentResolver,
    roleRepository: repositories.role,

    passwordHasher: { hashPassword: async (password) => password },
    random: {
      password: () => "unused-password",
      uuid: () => "10000000-0000-4000-8000-000000000001",
    },
    sessionRevocation: { revokeUserSessions: async () => ({}) },
    subjectAccessLifecycle,
    uow: mapUnitOfWork(
      unitOfWork,
      (tx) =>
        ({
          userRepository: tx.repositories.user,
          customAttributeDefinitions: tx.repositories.customAttribute,
          auditService: tx.auditService,
          subjectAccessMutation: {
            async runMutation<T>(
              _receipt: SubjectAccessMutationReceipt,
              mutation: () => Promise<T>,
              _resolveTarget: (result: T) => SubjectAccessTransitionTarget,
            ) {
              return await mutation();
            },
          },
          userDocumentInvalidation: tx.userDocumentInvalidation,
        }) satisfies AdminUserTransactionPorts,
    ),
  });
  const roleService = createRoleService({
    roleRepository: repositories.role,
    uow: mapUnitOfWork(unitOfWork, (tx) => ({
      roleRepository: tx.repositories.role,
      auditService: tx.auditService,
      userDocumentInvalidation: tx.userDocumentInvalidation,
    })),
  });
  return { employmentService, userService, roleService };
}

async function seedRoleDetailGraph(assignReviewer = true) {
  const client = await seedClient(getHarness().db, {
    clientCode: "role-detail",
    clientName: "Role detail",
    clientSecret: "synthetic",
    extAttributes: {},
  });
  const user = await seedUser(getHarness().db, {
    username: "role-holder",
    name: "Role Holder",
    userType: UserType.Formal,
  });
  const organization = await seedOrganization(getHarness().db, { orgCode: "ROLE", orgName: "Role Organization" });
  const position = await seedPosition(getHarness().db, { posCode: "ROLE", posName: "Role Position" });
  const employment = await seedEmployment(getHarness().db, {
    userId: user.id,
    orgId: organization.id,
    posId: position.id,
    status: EmploymentStatus.Enable,
    startTime: "2026-01-01",
  });
  const clientRole = { roleType: RoleType.Client, clientId: client.id } as const;
  const first = await seedRole(getHarness().db, {
    ...clientRole,
    roleCode: "ROLE:FIRST",
    roleName: "First role",
    roleKind: RoleKind.Composite,
  });
  const second = await seedRole(getHarness().db, { ...clientRole, roleCode: "ROLE:SECOND", roleName: "Second role" });
  const reviewer = await seedRole(getHarness().db, {
    roleCode: "global:reviewer",
    roleName: "Reviewer",
    roleType: RoleType.Global,
  });
  for (const role of assignReviewer ? [first, second, reviewer] : [first, second]) {
    await seedRoleAssignment(getHarness().db, {
      roleId: role.id,
      targetType: RoleAssignmentTargetType.Employment,
      targetId: employment.id,
      includeDescendants: false,
    });
  }
  return {
    employmentId: employment.id,
    organizationId: organization.id,
    positionId: position.id,
    reviewerRoleId: reviewer.id,
  };
}
