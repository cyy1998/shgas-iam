import { describe, expect, mock, test } from "bun:test";
import { createRoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import { ClientNotFoundError } from "@backend/directory/domain/client";
import { readPublishedUserDocument } from "@backend/documents/core/testing";
import {
  createCurrentUserDocumentProjectionBundle,
  createUserDocumentUpdateProcessor,
} from "@backend/documents/core/user/worker";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import {
  roles,
  UserDocumentRebuildReason,
  UserDocumentWorkStatus,
  userDocumentRebuildStates,
  userDocuments,
} from "@backend/platform/db/schema/public";
import { roleAssignments } from "@backend/platform/db/schema/role-assignments";
import {
  seedEmployment as seedEmploymentRow,
  seedPosition,
  seedRoleAssignment,
  seedUser,
  useDrizzlePostgresTestHarness,
} from "@backend/platform/db/testing";
import { seedClient, seedOrganization, seedRole as seedRoleRow } from "@backend/platform/db/testing/seed";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createAdminApiRepositories } from "@backend/surfaces/admin/composition/repositories";
import { createRoleAdapter } from "@backend/surfaces/admin/routes/admin/role/role.adapter";
import {
  RoleAssignmentExistsError,
  RoleAssignmentTargetNotFoundError,
  RoleCodeExistsError,
  RoleHasAssignmentError,
  RoleNotFoundError,
} from "@backend/surfaces/admin/services/role/contracts";
import type { AdminRoleTransactionPorts } from "@backend/surfaces/admin/services/role/role.service";
import { createRoleService } from "@backend/surfaces/admin/services/role/role.service";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import {
  mountAdminRpc,
  readAdminResult,
  requestAdminMutation,
  requestAdminQuery,
} from "@backend/surfaces/admin/testing/admin-rpc";
import {
  EmploymentStatus,
  OrganizationType,
  RoleAssignmentTargetType,
  RoleKind,
  RoleStatus,
  UserType,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { createDocumentCommandUnitOfWork, failAfter } from "../support/admin-harness";
import { waitForPostgresLock } from "../support/postgres-lock";

const now = new Date("2026-09-07T00:00:00Z");
const getPg = useDrizzlePostgresTestHarness();

type RolePortOverrides = {
  [K in "roleRepository" | "auditService" | "userDocumentInvalidation"]?: Partial<AdminRoleTransactionPorts[K]>;
};

function decorateRolePorts(ports: AdminRoleTransactionPorts, patch: RolePortOverrides) {
  return {
    ...ports,
    roleRepository: { ...ports.roleRepository, ...patch.roleRepository },
    auditService: { ...ports.auditService, ...patch.auditService },
    userDocumentInvalidation: { ...ports.userDocumentInvalidation, ...patch.userDocumentInvalidation },
  };
}

function pauseAfter<Args extends unknown[], Result>(
  write: (...args: Args) => Promise<Result>,
  reached: PromiseWithResolvers<void>,
  release: Promise<void>,
) {
  return async (...args: Args) => {
    const result = await write(...args);
    reached.resolve();
    await release;
    return result;
  };
}

function createCommand(decorate: (tx: AdminRoleTransactionPorts) => RolePortOverrides = () => ({})) {
  const enqueueRebuildJobs = mock(async () => ({
    enqueued: 1,
    jobIds: ["role-job"],
  }));
  const uow = createDocumentCommandUnitOfWork({
    sourceDb: getPg().db,
    clock: { nowDate: () => now },
    enqueueRebuildJobs,
  });
  return {
    enqueueRebuildJobs,
    service: createRoleService({
      roleRepository: createAdminApiRepositories(getPg().db).role,
      uow: mapUnitOfWork(uow, (tx) => {
        const ports = {
          roleRepository: tx.repositories.role,
          auditService: tx.auditService,
          userDocumentInvalidation: tx.userDocumentInvalidation,
        };
        return decorateRolePorts(ports, decorate(ports));
      }),
    }),
  };
}

function createRoleSurface(actorRoles?: string[]) {
  const adapter = createRoleAdapter({ roleService: createCommand().service });
  const app = new Hono();
  addTestAdminAuthorizationMiddleware(app, actorRoles);
  app.onError(createErrorHandler({ error: mock(), warn: mock(), info: mock() }));
  mountAdminRpc(app, { role: adapter.roleAdminRouter });
  return app;
}

test("Admin tRPC manages Global Roles with an explicit type and no Client", async () => {
  await seedRole("test-client:existing");
  const app = createRoleSurface();
  const global = { roleType: "global", roleCode: "global:reviewer", roleName: "Reviewer" };
  const created = await requestAdminMutation(app, "admin.role.create", global);
  expect(created.status).toBe(200);
  expect(await readAdminResult(created)).toMatchObject({
    changed: true,
    result: { roleType: "global", roleCode: "global:reviewer", clientId: null, client: null },
  });

  const legacy = await requestAdminMutation(app, "admin.role.create", {
    roleCode: "test-client:reader",
    roleName: "Reader",
    clientCode: "test-client",
  });
  expect(legacy.status).toBe(200);
  expect(await legacy.json()).toMatchObject({
    result: { data: { changed: true, result: { roleType: "client", client: { clientCode: "test-client" } } } },
  });

  for (const body of [
    { ...global, clientCode: "test-client" },
    { ...global, roleType: undefined, clientCode: "test-client" },
    { ...global, roleCode: "reviewer" },
    { ...global, roleCode: "global: " },
  ]) {
    expect((await requestAdminMutation(app, "admin.role.create", body)).status).toBe(400);
  }

  for (const [exactConditions, expected] of [
    [{}, ["test-client:existing", "global:reviewer", "test-client:reader"]],
    [{ roleType: "global" }, ["global:reviewer"]],
    [{ clientCode: "test-client" }, ["test-client:existing", "test-client:reader"]],
  ] as const) {
    const search = await requestAdminQuery(app, "admin.role.search", {
      pageNum: 1,
      pageSize: 10,
      conditions: { fuzzyConditions: {}, exactConditions },
    });
    expect(search.status).toBe(200);
    const data = z
      .object({ total: z.number(), result: z.array(z.object({ roleCode: z.string() })) })
      .parse(await readAdminResult(search));
    expect(data.total).toBe(expected.length);
    expect(data.result.map((role) => role.roleCode)).toEqual([...expected]);
  }

  const update = await requestAdminMutation(app, "admin.role.update", {
    roleCode: "global:reviewer",
    data: { roleName: "Updated", roleType: "client", clientCode: "test-client" },
  });
  expect(update.status).toBe(400);
  const hrApp = createRoleSurface(["iam:hr-admin"]);
  const denied = await requestAdminMutation(hrApp, "admin.role.create", { ...global, roleCode: "global:blocked" });
  expect(denied.status).toBe(403);

  const detail = await requestAdminQuery(app, "admin.role.detail", { roleCode: "global:reviewer" });
  expect(detail.status).toBe(200);
  expect(await readAdminResult(detail)).toMatchObject({ roleName: "Reviewer", roleType: "global", client: null });
  const deleted = await requestAdminMutation(app, "admin.role.delete", { roleCode: "global:reviewer" });
  expect(deleted.status).toBe(200);
  expect((await requestAdminMutation(app, "admin.role.create", global)).status).toBe(409);
});

test("Admin creates and reads Basic and explicit Composite Roles under either ownership", async () => {
  await seedRole("test-client:existing");
  const app = createRoleSurface();

  const creations = [
    { roleCode: "test-client:legacy", roleName: "Legacy", clientCode: "test-client" },
    { roleCode: "test-client:basic", roleName: "Basic", clientCode: "test-client", roleKind: "basic" },
    { roleCode: "global:basic", roleName: "Basic", roleType: "global", roleKind: "basic" },
    { roleCode: "test-client:composite", roleName: "Composite", clientCode: "test-client", roleKind: "composite" },
    { roleCode: "global:composite", roleName: "Composite", roleType: "global", roleKind: "composite" },
  ];
  for (const input of creations) {
    const expected = {
      roleCode: input.roleCode,
      roleKind: input.roleKind ?? "basic",
      roleType: input.roleType ?? "client",
      client: input.clientCode ? { clientCode: input.clientCode } : null,
      assignmentCount: 0,
    };
    const response = await requestAdminMutation(app, "admin.role.create", input);
    expect(response.status).toBe(200);
    expect(await readAdminResult(response)).toMatchObject({ changed: true, result: expected });

    const detail = await requestAdminQuery(app, "admin.role.detail", { roleCode: input.roleCode });
    expect(detail.status).toBe(200);
    expect(await readAdminResult(detail)).toMatchObject(expected);
  }

  const composite = creations[4]!;
  const rejected = await requestAdminMutation(app, "admin.role.update", {
    roleCode: composite.roleCode,
    data: { roleKind: "basic" },
  });
  expect(rejected.status).toBe(400);
  const invalid = await requestAdminMutation(app, "admin.role.create", {
    ...composite,
    roleCode: "global:invalid",
    roleKind: "unknown",
  });
  expect(invalid.status).toBe(400);

  const search = await requestAdminQuery(app, "admin.role.search", {
    pageNum: 1,
    pageSize: 10,
    conditions: { fuzzyConditions: {}, exactConditions: {} },
  });
  expect(search.status).toBe(200);
  expect(await readAdminResult(search)).toMatchObject({
    total: 6,
    result: [
      { roleCode: "test-client:existing", roleKind: "basic", roleType: "client" },
      { roleCode: "test-client:legacy", roleKind: "basic", roleType: "client" },
      { roleCode: "test-client:basic", roleKind: "basic", roleType: "client" },
      { roleCode: "global:basic", roleKind: "basic", roleType: "global" },
      { roleCode: "test-client:composite", roleKind: "composite", roleType: "client" },
      { roleCode: "global:composite", roleKind: "composite", roleType: "global" },
    ],
  });
});

test("Admin saves a cross-Client Role Inclusion and reads both ends", async () => {
  const app = createRoleSurface();
  const root = await requestAdminMutation(app, "admin.role.create", {
    roleCode: "global:duty",
    roleName: "Duty",
    roleType: "global",
    roleKind: "composite",
  });
  expect(root.status).toBe(200);
  const child = await seedRole("test-client:reader");
  const saved = await requestAdminMutation(app, "admin.role.update", {
    roleCode: "global:duty",
    data: { inclusions: { addRoleIds: [child.id], removeRoleIds: [] } },
  });
  expect(saved.status).toBe(200);
  const parentDetail = await readAdminResult(
    await requestAdminQuery(app, "admin.role.detail", { roleCode: "global:duty" }),
  );
  const childDetail = await readAdminResult(
    await requestAdminQuery(app, "admin.role.detail", { roleCode: "test-client:reader" }),
  );
  expect(parentDetail).toMatchObject({
    members: [{ id: child.id, roleCode: child.roleCode, client: { clientCode: "test-client" } }],
    containers: [],
  });
  expect(childDetail).toMatchObject({
    members: [],
    containers: [{ roleCode: "global:duty", client: null }],
  });
});

test("Admin Role deletion removes both sides of the graph and keeps the emptied composite assignable", async () => {
  const emptyAfterDeletion = await seedRole("emptied", RoleKind.Composite);
  const otherContainer = await seedRole("other-container", RoleKind.Composite);
  const removed = await seedRole("removed", RoleKind.Composite);
  const leaf = await seedRole("leaf");
  const { employment } = await seedEmployment();
  const { service } = createCommand();
  for (const [container, member] of [
    [emptyAfterDeletion, removed],
    [otherContainer, removed],
    [removed, leaf],
    [otherContainer, leaf],
  ] as const) {
    await service.updateRole(container.roleCode, { inclusions: { addRoleIds: [member.id], removeRoleIds: [] } });
  }
  const before = await facts();
  const app = createRoleSurface();
  const response = await requestAdminMutation(app, "admin.role.delete", { roleCode: "removed" });
  expect(response.status).toBe(200);
  expect(await readAdminResult(response)).toMatchObject({ changed: true, result: null });

  const absent = await requestAdminQuery(app, "admin.role.detail", { roleCode: "removed" });
  expect(absent.status).toBe(404);
  const emptied = await requestAdminQuery(app, "admin.role.detail", { roleCode: "emptied" });
  expect(await readAdminResult(emptied)).toMatchObject({
    id: emptyAfterDeletion.id,
    roleKind: RoleKind.Composite,
    members: [],
  });
  const other = await requestAdminQuery(app, "admin.role.detail", { roleCode: "other-container" });
  expect(await readAdminResult(other)).toMatchObject({ members: [{ id: leaf.id }] });
  const surviving = await requestAdminQuery(app, "admin.role.detail", { roleCode: "leaf" });
  expect(await readAdminResult(surviving)).toMatchObject({ containers: [{ id: otherContainer.id }] });

  const after = await facts();
  expect(after.roles.find(({ id }) => id === removed.id)?.isDelete).toBe(true);
  expect(after.inclusions).toEqual([{ containerRoleId: otherContainer.id, memberRoleId: leaf.id }]);
  expect(after.audits.slice(before.audits.length)).toMatchObject([
    {
      action: "admin.role.delete",
      targetId: removed.id,
      details: {
        deleted: true,
        changed: true,
        inclusions: {
          removedContainerRoleIds: [emptyAfterDeletion.id, otherContainer.id],
          removedMemberRoleIds: [leaf.id],
        },
      },
    },
  ]);
  const previousOutboxIds = new Set(before.outbox.map(({ id }) => id));
  const deletionSources = after.outbox.filter(({ id }) => !previousOutboxIds.has(id)).map(({ source }) => source);
  expect(deletionSources).toHaveLength(3);
  expect(deletionSources).toEqual(
    expect.arrayContaining(
      [removed.id, emptyAfterDeletion.id, otherContainer.id].map((roleId) =>
        expect.objectContaining({ change: { kind: "role", roleId } }),
      ),
    ),
  );

  const assigned = await requestAdminMutation(app, "admin.role.assignments.create", {
    roleCode: "emptied",
    data: {
      targetType: RoleAssignmentTargetType.Employment,
      employmentId: employment.id,
    },
  });
  expect(assigned.status).toBe(200);
  const effective = await createRoleAssignmentResolver(getPg().db).resolveEffectiveRoles({
    employmentIds: [employment.id],
  });
  expect(effective.get(employment.id)).toEqual([{ id: emptyAfterDeletion.id, roleCode: emptyAfterDeletion.roleCode }]);
});

test("PostgreSQL rejects invalid Role ownership and reserved codes", async () => {
  const clientRole = await seedRole("test-client:existing");
  for (const [roleType, roleCode, clientId] of [
    ["client", "test-client:missing", null],
    ["client", "global:reserved", clientRole.clientId],
    ["global", "global:owned", clientRole.clientId],
    ["global", "missing-prefix", null],
    ["global", "global:", null],
    ["global", "global: \t\r\n", null],
    ["global", "global:\uFEFF", null],
    ["global", "global:\u00A0\uFEFF\u2028\u3000", null],
    ["unknown", "unknown-type", null],
  ] as const) {
    const error = await captureRejection(getPg().sql`
      INSERT INTO role (role_type, role_code, role_name, client_id)
      VALUES (${roleType}, ${roleCode}, 'Invalid role', ${clientId})`);
    expect(extractPostgresError(error)).toEqual({ code: "23514", constraint: "role_type_ownership_check" });
  }
  const orphaned = await captureRejection(getPg().sql`
    INSERT INTO role (role_code, role_name, client_id)
    VALUES ('missing:role', 'Missing owner', 99999)`);
  expect(extractPostgresError(orphaned)).toEqual({ code: "23503", constraint: "role_client_id_fkey" });

  const roleCode = "global:\uFEFFreviewer\u00A0";
  const valid = await getPg().sql`INSERT INTO role (role_type, role_code, role_name)
    VALUES ('global', ${roleCode}, 'Reviewer') RETURNING role_code`;
  expect([...valid]).toEqual([{ role_code: roleCode }]);
});

async function seedRole(roleCode = "ROLE", roleKind = RoleKind.Basic, status = RoleStatus.Enable) {
  const client =
    (await getPg().db.query.clients.findFirst({ where: { clientCode: "test-client" } })) ??
    (await seedClient(getPg().db, { clientCode: "test-client", clientName: "Test", clientSecret: "synthetic" }));
  return seedRoleRow(getPg().db, { roleCode, clientId: client.id, roleKind, status });
}

test("loads names only for the requested role identities, including duplicate names", async () => {
  const first = await seedRole("APP:ADMIN");
  const second = await seedRole("OTHER:ADMIN");
  await seedRole("UNRELATED");
  await getPg().db.update(roles).set({ roleName: "管理员" }).where(eq(roles.id, first.id));
  await getPg().db.update(roles).set({ roleName: "管理员" }).where(eq(roles.id, second.id));
  const repository = createAdminApiRepositories(getPg().db).role;
  const names = await repository.getRoleNamesByIds([first.id, second.id, first.id]);
  expect(names.sort((a, b) => a.roleCode.localeCompare(b.roleCode))).toEqual([
    { roleCode: "APP:ADMIN", roleName: "管理员" },
    { roleCode: "OTHER:ADMIN", roleName: "管理员" },
  ]);
  const empty = await repository.getRoleNamesByIds([]);
  expect(empty).toEqual([]);
});

async function seedEmployment() {
  const user = await seedUser(getPg().db, { username: "holder", name: "Holder", userType: UserType.Formal });
  const organization = await seedOrganization(getPg().db, {
    orgCode: "ORG",
    orgName: "Organization",
    orgType: OrganizationType.Department,
  });
  const position = await seedPosition(getPg().db, { posCode: "POSITION", posName: "Position" });
  const employment = await seedEmploymentRow(getPg().db, {
    userId: user.id,
    orgId: organization.id,
    posId: position.id,
    status: EmploymentStatus.Enable,
    startTime: "2026-08-01",
  });
  return { user, employment, organization, position };
}

async function seedHolder(roleId: number, targetType = RoleAssignmentTargetType.Employment) {
  const holder = await seedEmployment();
  const assignment = await seedRoleAssignment(getPg().db, {
    roleId,
    targetType,
    targetId: targetType === RoleAssignmentTargetType.Organization ? holder.organization.id : holder.employment.id,
    includeDescendants: false,
  });
  return { ...holder, assignment };
}

test("assigns an empty Composite Role to an employment, a position and an organization with subtree scope", async () => {
  const { user, employment, position, organization } = await seedEmployment();
  const childOrganization = await seedOrganization(getPg().db, {
    orgCode: "CHILD",
    orgName: "Child",
    parentId: organization.id,
    orgType: OrganizationType.Department,
  });
  const childPosition = await seedPosition(getPg().db, { posCode: "CHILD", posName: "Child" });
  const child = await seedEmploymentRow(getPg().db, {
    userId: user.id,
    orgId: childOrganization.id,
    posId: childPosition.id,
    status: EmploymentStatus.Enable,
    startTime: employment.startTime,
  });
  const app = createRoleSurface();
  const roleCode = "global:composite";
  const created = await requestAdminMutation(app, "admin.role.create", {
    roleCode,
    roleName: "Composite",
    roleType: "global",
    roleKind: "composite",
  });
  expect(created.status).toBe(200);

  const resolver = createRoleAssignmentResolver(getPg().db);
  const employmentIds = [employment.id, child.id];
  const effectiveCodes = async () => {
    const result = await resolver.resolveEffectiveRoles({ employmentIds });
    return employmentIds.map((id) => result.get(id)?.map((role) => role.roleCode));
  };
  const searchBody = { pageNum: 1, pageSize: 10, conditions: { fuzzyConditions: {}, exactConditions: {} } };
  for (const { input, targetId } of [
    { input: { targetType: "employment", employmentId: employment.id }, targetId: employment.id },
    { input: { targetType: "position", posCode: position.posCode }, targetId: position.id },
    {
      input: { targetType: "organization", orgCode: organization.orgCode, includeDescendants: false },
      targetId: organization.id,
    },
  ]) {
    const assigned = await requestAdminMutation(app, "admin.role.assignments.create", { roleCode, data: input });
    expect(assigned.status).toBe(200);
    const data = z
      .object({ changed: z.literal(true), result: z.object({ id: z.number() }) })
      .parse(await readAdminResult(assigned));
    const expected = { id: data.result.id, targetType: input.targetType, targetId, includeDescendants: false };
    const page = await requestAdminQuery(app, "admin.role.assignments.search", { roleCode, query: searchBody });
    expect(page.status).toBe(200);
    expect(await readAdminResult(page)).toMatchObject({ total: 1, result: [expected] });
    expect(await effectiveCodes()).toEqual([[roleCode], []]);

    const assignment = { roleCode, assignmentId: data.result.id };
    if (input.targetType === "organization") {
      expect(
        (
          await requestAdminMutation(app, "admin.role.assignments.updateScope", {
            ...assignment,
            includeDescendants: true,
          })
        ).status,
      ).toBe(200);
      const expandedPage = await requestAdminQuery(app, "admin.role.assignments.search", {
        roleCode,
        query: searchBody,
      });
      expect(await readAdminResult(expandedPage)).toMatchObject({
        total: 1,
        result: [{ ...expected, includeDescendants: true }],
      });
      expect(await effectiveCodes()).toEqual([[roleCode], [roleCode]]);
    }
    const removed = await requestAdminMutation(app, "admin.role.assignments.delete", assignment);
    expect(removed.status).toBe(200);
    expect(await effectiveCodes()).toEqual([[], []]);
  }
});

async function facts() {
  return {
    roles: await getPg().db.query.roles.findMany({ orderBy: { id: "asc" } }),
    assignments: await getPg().db.query.roleAssignments.findMany({ orderBy: { id: "asc" } }),
    inclusions: await getPg().db.query.roleInclusions.findMany({
      orderBy: { containerRoleId: "asc", memberRoleId: "asc" },
    }),
    outbox: await getPg().db.query.userDocumentOutboxEntries.findMany({ orderBy: { id: "asc" } }),
    audits: await getPg().db.query.auditLogs.findMany({ orderBy: { id: "asc" } }),
    dirty: await getPg().db.query.userDocumentRebuildStates.findMany(),
  };
}

test("searches employment role assignments by the displayed organization and position", async () => {
  const role = await seedRole();
  const holder = await seedHolder(role.id);
  const { service } = createCommand();
  for (const text of ["Organization", "org", "Position", "position", "Holder"]) {
    const page = await service.searchAssignments(role.roleCode, {
      pageNum: 1,
      pageSize: 1,
      conditions: {
        fuzzyConditions: { text },
        exactConditions: { targetType: RoleAssignmentTargetType.Employment, includeDescendants: false },
      },
    });
    expect(page.total).toBe(1);
    expect(page.result.map((row) => row.id)).toEqual([holder.assignment.id]);
  }
  const empty = await service.searchAssignments(role.roleCode, {
    pageNum: 1,
    pageSize: 1,
    conditions: { fuzzyConditions: { text: "no-such-target" }, exactConditions: {} },
  });
  expect(empty).toMatchObject({ result: [], total: 0 });
});

async function publish(userId: number, version: string) {
  const processor = createUserDocumentUpdateProcessor({
    db: getPg().db,
    projection: createCurrentUserDocumentProjectionBundle(),
    clock: { nowDate: () => now },
    batchSize: 10,
    logger: { warn() {} },
    jobProducer: {
      enqueueOutboxEntries: async () => ({ enqueued: 0, jobIds: [] }),
      enqueueRebuildJobs: async () => ({ enqueued: 0, jobIds: [] }),
    },
    subjectFactsPublisher: { publish: async () => ({ status: "published" }) },
    subjectAccessRepair: { repairSubject: async () => ({ status: "stable" }) },
  });
  const result = await processor.process({
    userId,
    version: version,
    reason: UserDocumentRebuildReason.ManualRebuild,
  });
  expect(result.status).toBe("rebuilt");
  const row = await readPublishedUserDocument(getPg().db, userId);
  if (!row?.document) throw new Error("Expected a live User Document");
  return { document: row.document };
}

describe("Role mutations through production PostgreSQL UnitOfWork", () => {
  test("rejects forbidden or invalid Role Inclusion edits without changing facts", async () => {
    const container = await seedRole("container", RoleKind.Composite);
    const disabled = await seedRole("disabled", RoleKind.Composite, RoleStatus.Disable);
    const basic = await seedRole("basic");
    const deleted = await seedRole("deleted");
    const { service } = createCommand();
    const include = (id: number, removeRoleIds: number[] = []) => ({ addRoleIds: [id], removeRoleIds });
    await service.deleteRole(deleted.roleCode);
    await service.updateRole(container.roleCode, { inclusions: include(disabled.id) });
    const before = await facts();

    for (const [roleCode, data, errorType] of [
      [basic.roleCode, { inclusions: include(container.id) }, BadRequestError],
      [container.roleCode, { inclusions: include(container.id) }, BadRequestError],
      [disabled.roleCode, { inclusions: include(container.id) }, BadRequestError],
      [
        container.roleCode,
        { inclusions: include(deleted.id, [disabled.id]), roleName: "Partial update" },
        RoleNotFoundError,
      ],
    ] as const) {
      expect(await captureRejection(service.updateRole(roleCode, data))).toBeInstanceOf(errorType);
    }

    const hr = createRoleSurface(["iam:hr-admin"]);
    const denied = await requestAdminMutation(hr, "admin.role.update", {
      roleCode: "container",
      data: { inclusions: include(basic.id, [disabled.id]) },
    });
    expect(denied.status).toBe(403);
    expect(await facts()).toEqual(before);
  });

  test("audits explicit Role Inclusion intent and the actual delta without duplicate publication work", async () => {
    const container = await seedRole("container", RoleKind.Composite);
    const retained = await seedRole("retained");
    const added = await seedRole("added");
    const absent = await seedRole("absent");
    const { user } = await seedHolder(container.id);
    const { service, enqueueRebuildJobs } = createCommand();
    await service.updateRole(container.roleCode, { inclusions: { addRoleIds: [retained.id], removeRoleIds: [] } });

    const intent = { addRoleIds: [retained.id, added.id], removeRoleIds: [absent.id] };
    const beforeChange = await facts();
    const changed = await service.updateRole(container.roleCode, { inclusions: intent });
    expect(changed).toEqual({ changed: true, result: null });
    const afterChange = await facts();
    expect(afterChange.outbox).toHaveLength(beforeChange.outbox.length + 1);
    expect(afterChange.dirty).toMatchObject([{ userId: user.id, version: "2" }]);
    expect(afterChange.audits.at(-1)).toMatchObject({
      details: { changed: true, inclusionIntent: intent, inclusions: { addRoleIds: [added.id], removeRoleIds: [] } },
    });

    enqueueRebuildJobs.mockClear();
    const replay = await service.updateRole(container.roleCode, { inclusions: intent });
    expect(replay).toEqual({ changed: false, result: null });
    const afterReplay = await facts();
    expect(afterReplay.roles).toEqual(afterChange.roles);
    expect(afterReplay.audits).toHaveLength(afterChange.audits.length + 1);
    expect(afterReplay.audits.at(-1)).toMatchObject({
      details: { changed: false, inclusionIntent: intent, inclusions: { addRoleIds: [], removeRoleIds: [] } },
    });

    const renamed = await service.updateRole(container.roleCode, { roleName: "Renamed", inclusions: intent });
    expect(renamed).toEqual({ changed: true, result: null });
    const afterRename = await facts();
    expect(afterRename.audits).toHaveLength(afterReplay.audits.length + 1);
    expect(afterRename.audits.at(-1)).toMatchObject({
      details: {
        changed: true,
        patch: { roleName: "Renamed" },
        inclusionIntent: intent,
        inclusions: { addRoleIds: [], removeRoleIds: [] },
      },
    });
    expect(afterRename.inclusions).toEqual(afterChange.inclusions);
    expect(afterRename.outbox).toEqual(afterChange.outbox);
    expect(afterRename.dirty).toEqual(afterChange.dirty);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
  });

  test("rolls back the Role Inclusion when a required transaction participant fails", async () => {
    const container = await seedRole("container", RoleKind.Composite);
    const member = await seedRole("member");
    const error = new Error("source invalidation failed");
    const { service } = createCommand((tx) => ({
      userDocumentInvalidation: {
        recordChanges: failAfter(tx.userDocumentInvalidation.recordChanges, error),
      },
    }));
    const before = await facts();
    const rejected = await captureRejection(
      service.updateRole(container.roleCode, {
        inclusions: { addRoleIds: [member.id], removeRoleIds: [] },
      }),
    );
    expect(rejected).toBe(error);
    expect(await facts()).toEqual(before);
  });

  test.each([
    RoleAssignmentTargetType.Employment,
    RoleAssignmentTargetType.Position,
    RoleAssignmentTargetType.Organization,
  ])("a direct %s assignment blocks deletion before either inclusion edge is removed", async (targetType) => {
    const container = await seedRole("container", RoleKind.Composite);
    const removed = await seedRole("blocked", RoleKind.Composite);
    const leaf = await seedRole("leaf");
    const { employment, position, organization } = await seedEmployment();
    const { service } = createCommand();
    await service.updateRole(container.roleCode, { inclusions: { addRoleIds: [removed.id], removeRoleIds: [] } });
    await service.updateRole(removed.roleCode, { inclusions: { addRoleIds: [leaf.id], removeRoleIds: [] } });
    await service.createAssignment(removed.roleCode, {
      targetType,
      employmentId: employment.id,
      posCode: position.posCode,
      orgCode: organization.orgCode,
    });

    const before = await facts();
    expect(await captureRejection(service.deleteRole(removed.roleCode))).toBeInstanceOf(RoleHasAssignmentError);
    expect(await facts()).toEqual(before);
  });

  test("rolls back the soft delete, both edges, and audit when recording the deletion Outbox fails", async () => {
    const container = await seedRole("container", RoleKind.Composite);
    const removed = await seedRole("removed", RoleKind.Composite);
    const leaf = await seedRole("leaf");
    await seedHolder(container.id);
    const { service } = createCommand();
    await service.updateRole(container.roleCode, { inclusions: { addRoleIds: [removed.id], removeRoleIds: [] } });
    await service.updateRole(removed.roleCode, { inclusions: { addRoleIds: [leaf.id], removeRoleIds: [] } });
    const before = await facts();

    const error = new Error("deletion Outbox failed");
    const failing = createCommand((tx) => ({
      userDocumentInvalidation: {
        recordChanges: failAfter(tx.userDocumentInvalidation.recordChanges, error),
      },
    }));
    expect(await captureRejection(failing.service.deleteRole(removed.roleCode))).toBe(error);
    expect(await facts()).toEqual(before);
    expect(failing.enqueueRebuildJobs).not.toHaveBeenCalled();
  });

  test.each(["delete", "add"] as const)(
    "when %s locks the graph first, no edge to a deleted Role survives",
    async (first) => {
      const container = await seedRole("container", RoleKind.Composite);
      const member = await seedRole("member");
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const paused = createCommand((tx) => ({
        auditService: {
          recordAuditLog: pauseAfter(tx.auditService.recordAuditLog, ready, release.promise),
        },
      })).service;
      const concurrent = createCommand().service;
      const add = (service: typeof paused) =>
        service.updateRole(container.roleCode, { inclusions: { addRoleIds: [member.id], removeRoleIds: [] } });
      const remove = (service: typeof paused) => service.deleteRole(member.roleCode);
      const firstPending = (first === "delete" ? remove : add)(paused);
      let secondPending: Promise<unknown> | undefined;
      try {
        await Promise.race([ready.promise, firstPending]);
        secondPending = (first === "delete" ? add : remove)(concurrent);
        const completed = Promise.allSettled([secondPending]);
        await Promise.race([
          waitForPostgresLock(getPg().sql, "role-inclusion-graph"),
          completed.then(() => {
            throw new Error("The second graph write settled before the first committed");
          }),
        ]);
        release.resolve();
        expect(await firstPending).toMatchObject({ changed: true });
        const [second] = await completed;
        expect(second).toMatchObject(
          first === "delete"
            ? { status: "rejected", reason: expect.any(RoleNotFoundError) }
            : { status: "fulfilled", value: { changed: true } },
        );
      } finally {
        release.resolve();
        await Promise.allSettled([firstPending, secondPending]);
      }

      const after = await facts();
      expect(after.roles.find(({ id }) => id === member.id)?.isDelete).toBe(true);
      expect(after.inclusions).toEqual([]);
      expect(after.audits.map(({ action }) => action)).toEqual(
        first === "delete" ? ["admin.role.delete"] : ["admin.role.update", "admin.role.delete"],
      );
      expect(after.outbox).toHaveLength(first === "delete" ? 1 : 3);
    },
  );

  test("serializes disjoint graph edits so only one side of a concurrent cycle commits", async () => {
    const a = await seedRole("a", RoleKind.Composite);
    const b = await seedRole("b", RoleKind.Composite, RoleStatus.Pause);
    const c = await seedRole("c", RoleKind.Composite);
    const d = await seedRole("d", RoleKind.Composite, RoleStatus.Disable);
    const include = (id: number) => ({ inclusions: { addRoleIds: [id], removeRoleIds: [] } });
    const { service } = createCommand();
    await service.updateRole(b.roleCode, include(c.id));
    await service.updateRole(d.roleCode, include(a.id));
    const before = await facts();
    const audited = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = createCommand((tx) => ({
      auditService: {
        recordAuditLog: pauseAfter(tx.auditService.recordAuditLog, audited, release.promise),
      },
    })).service;
    const winner = first.updateRole(a.roleCode, include(b.id));
    await Promise.race([audited.promise, winner]);
    const contender = service.updateRole(c.roleCode, include(d.id)).catch((error: unknown) => error);
    try {
      await waitForPostgresLock(getPg().sql, "role-inclusion-graph");
    } finally {
      release.resolve();
    }
    const result = await winner;
    expect(result.changed).toBe(true);
    expect(await contender).toBeInstanceOf(BadRequestError);

    const after = await facts();
    expect(after.inclusions).toEqual([{ containerRoleId: a.id, memberRoleId: b.id }, ...before.inclusions]);
    expect(after.audits).toHaveLength(before.audits.length + 1);
    expect(after.audits.at(-1)).toMatchObject({
      action: "admin.role.update",
      targetId: a.id,
      details: { inclusions: { addRoleIds: [b.id], removeRoleIds: [] } },
    });
    expect(after.outbox).toHaveLength(before.outbox.length + 1);
    expect(after.outbox.map(({ source }) => source)).toContainEqual(
      expect.objectContaining({
        change: { kind: "role", roleId: a.id },
      }),
    );
  });

  for (const entry of ["status", "profile"] as const) {
    test(`a waiting ${entry} observes Pause without resetting status or duplicating dirty`, async () => {
      const role = await seedRole();
      const { user } = await seedHolder(role.id);
      const written = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const first = createCommand((tx) => ({
        roleRepository: {
          updateRoleByCode: pauseAfter(tx.roleRepository.updateRoleByCode, written, release.promise),
        },
      })).service;
      const pending = first.updateRoleStatus("ROLE", RoleStatus.Pause);
      await Promise.race([written.promise, pending]);
      const second = createCommand().service;
      const competing =
        entry === "status"
          ? second.updateRoleStatus("ROLE", RoleStatus.Pause)
          : second.updateRole("ROLE", { roleName: "New name" });
      try {
        await waitForPostgresLock(getPg().sql, "role");
      } finally {
        release.resolve();
        await Promise.allSettled([pending, competing]);
      }
      const result = await competing;
      expect(result).toEqual({ changed: entry === "profile", result: null });
      const after = await facts();
      expect(after.roles[0]).toMatchObject({
        status: RoleStatus.Pause,
        roleName: entry === "profile" ? "New name" : "ROLE",
      });
      expect(after.audits).toMatchObject([
        { details: { changed: true } },
        { details: { changed: entry === "profile" } },
      ]);
      expect(after.dirty).toMatchObject([{ userId: user.id, version: "1" }]);
    });
  }

  test("unknown Assignment unique constraints preserve the production cause and roll back", async () => {
    const role = await seedRole();
    const { employment } = await seedHolder(role.id);
    const other = await seedRole("OTHER");
    await getPg().sql`create unique index assignment_test_target_unique on role_assignment(target_type, target_id)`;
    try {
      const before = await facts();
      const error = await captureRejection(
        createCommand().service.createAssignment(other.roleCode, {
          targetType: RoleAssignmentTargetType.Employment,
          employmentId: employment.id,
        }),
      );
      expect(error).not.toBeInstanceOf(RoleAssignmentExistsError);
      expect(error).toHaveProperty("cause");
      expect(extractPostgresError(error)).toEqual({
        code: "23505",
        constraint: "assignment_test_target_unique",
      });
      expect(await facts()).toEqual(before);
    } finally {
      await getPg().sql`drop index assignment_test_target_unique`;
    }
  });

  for (const entry of ["status", "profile-status"] as const) {
    test(`${entry} after a concurrent Pause registers the actual Enable change and invalidates published authorization`, async () => {
      const role = await seedRole();
      const { user, employment } = await seedHolder(role.id);
      await getPg().db.insert(userDocumentRebuildStates).values({
        userId: user.id,
        version: "1",
        status: UserDocumentWorkStatus.Pending,
      });
      await publish(user.id, "1");
      const firstWritten = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      const secondReady = Promise.withResolvers<void>();
      const releaseSecond = Promise.withResolvers<void>();
      const first = createCommand((tx) => ({
        roleRepository: {
          updateRoleByCode: pauseAfter(tx.roleRepository.updateRoleByCode, firstWritten, releaseFirst.promise),
        },
      })).service;
      const second = createCommand((tx) => ({
        roleRepository: {
          updateRoleByCode: async (code, patch) => {
            secondReady.resolve();
            await releaseSecond.promise;
            return await tx.roleRepository.updateRoleByCode(code, patch);
          },
        },
      })).service;
      const firstPending = first.updateRoleStatus("ROLE", RoleStatus.Pause);
      await Promise.race([firstWritten.promise, firstPending]);
      const secondPending =
        entry === "status"
          ? second.updateRoleStatus("ROLE", RoleStatus.Enable)
          : second.updateRole("ROLE", { status: RoleStatus.Enable });
      try {
        await waitForPostgresLock(getPg().sql, "role");
        releaseFirst.resolve();
        const firstResult = await firstPending;
        expect(firstResult).toEqual({ changed: true, result: null });
        await Promise.race([secondReady.promise, secondPending]);
        const paused = await publish(user.id, "2");
        expect(paused.document.employments[0]!.clientRoles).toEqual({});
      } finally {
        releaseFirst.resolve();
        releaseSecond.resolve();
        await Promise.allSettled([firstPending, secondPending]);
      }
      const result = await secondPending;
      expect(result).toEqual({ changed: true, result: null });
      const after = await facts();
      expect(after.roles[0]!.status).toBe(RoleStatus.Enable);
      expect(after.audits).toMatchObject([
        { details: { changed: true, status: RoleStatus.Pause } },
        { details: { changed: true, status: RoleStatus.Enable } },
      ]);
      expect(after.dirty).toMatchObject([
        {
          userId: user.id,
          version: "3",
          status: UserDocumentWorkStatus.Pending,
        },
      ]);
      const [stalePublished] = await getPg().db.select().from(userDocuments);
      expect(stalePublished!.sourceVersion).toBe("2");
      const resolver = createRoleAssignmentResolver(getPg().db);
      if (role.clientId === null) throw new Error("Expected a Client Role");
      const effective = await resolver.resolveEffectiveRoles({
        employmentIds: [employment.id],
        clientId: role.clientId,
      });
      expect(effective.get(employment.id)).toEqual([{ id: role.id, roleCode: "ROLE" }]);
      const otherClient = await resolver.resolveEffectiveRoles({
        employmentIds: [employment.id],
        clientId: role.clientId + 1,
      });
      expect(otherClient.get(employment.id)).toEqual([]);
      const rebuilt = await publish(user.id, "3");
      expect(rebuilt.document.employments[0]!.clientRoles).toEqual({ "c:test-client": ["ROLE"] });
    });
  }

  test("profile no-op is silent while both explicit status entries preserve intent without dirty", async () => {
    const role = await seedRole();
    await seedHolder(role.id);
    const { service, enqueueRebuildJobs } = createCommand();
    const before = await facts();
    const profile = await service.updateRole("ROLE", {
      roleName: "ROLE",
      description: null,
    });
    expect(profile).toEqual({ changed: false, result: null });
    expect(await facts()).toEqual(before);
    const status = await service.updateRoleStatus("ROLE", RoleStatus.Enable);
    const profileStatus = await service.updateRole("ROLE", {
      status: RoleStatus.Enable,
    });
    expect(status).toEqual({ changed: false, result: null });
    expect(profileStatus).toEqual({ changed: false, result: null });
    const after = await facts();
    expect(after.roles).toEqual(before.roles);
    expect(after.dirty).toEqual([]);
    expect(after.audits).toMatchObject([{ details: { changed: false } }, { details: { changed: false } }]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
  });

  test("missing, empty, assignment blocker and repeated deletes never fabricate changes", async () => {
    const { service } = createCommand();
    expect(await captureRejection(service.updateRole("MISSING", {}))).toBeInstanceOf(BadRequestError);
    for (const command of [
      () => service.deleteRole("MISSING"),
      () => service.updateRole("MISSING", { roleName: "Name" }),
      () => service.updateRoleStatus("MISSING", RoleStatus.Pause),
    ]) {
      expect(await captureRejection(command())).toBeInstanceOf(RoleNotFoundError);
    }
    const role = await seedRole();
    const { assignment } = await seedHolder(role.id);
    expect(await captureRejection(service.deleteRole("ROLE"))).toBeInstanceOf(RoleHasAssignmentError);
    const deleted = await service.deleteAssignment("ROLE", assignment.id);
    expect(deleted).toEqual({ changed: true, result: null });
    const before = await facts();
    expect(await captureRejection(service.deleteAssignment("ROLE", assignment.id))).toBeInstanceOf(
      RoleAssignmentTargetNotFoundError,
    );
    expect(await facts()).toEqual(before);
    expect(await service.deleteRole("ROLE")).toEqual({
      changed: true,
      result: null,
    });
    const afterDelete = await facts();
    expect(await captureRejection(service.deleteRole("ROLE"))).toBeInstanceOf(RoleNotFoundError);
    expect(await facts()).toEqual(afterDelete);
  });

  test.each(["delete", "assign"] as const)(
    "when %s holds the Role first, creation and deletion cannot both commit",
    async (first) => {
      const role = await seedRole();
      const { employment, user } = await seedHolder(role.id);
      await getPg().db.delete(roleAssignments);
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const firstService = createCommand((tx) => ({
        roleRepository: {
          countAssignmentsByRoleId: pauseAfter(tx.roleRepository.countAssignmentsByRoleId, ready, release.promise),
          createAssignment: pauseAfter(tx.roleRepository.createAssignment, ready, release.promise),
        },
      })).service;
      const secondService = createCommand().service;
      const assignment = {
        targetType: RoleAssignmentTargetType.Employment,
        employmentId: employment.id,
      };
      const firstPending =
        first === "delete"
          ? firstService.deleteRole(role.roleCode)
          : firstService.createAssignment(role.roleCode, assignment);
      let secondResult: PromiseSettledResult<unknown> | undefined;
      let competing: Promise<unknown> | undefined;
      try {
        await Promise.race([ready.promise, firstPending]);
        competing =
          first === "delete"
            ? secondService.createAssignment(role.roleCode, assignment)
            : secondService.deleteRole(role.roleCode);
        const completed = Promise.allSettled([competing]);
        // The competing command either waits on the Role or settles while the first transaction is open.
        await Promise.race([waitForPostgresLock(getPg().sql, "role"), completed]);
        release.resolve();
        await firstPending;
        [secondResult] = await completed;
      } finally {
        release.resolve();
        await Promise.allSettled([firstPending, competing]);
      }

      const after = await facts();
      expect(secondResult).toEqual({
        status: "rejected",
        reason: expect.any(first === "delete" ? RoleNotFoundError : RoleHasAssignmentError),
      });
      expect(after.roles[0]?.isDelete).toBe(first === "delete");
      expect(after.assignments).toEqual(
        first === "delete" ? [] : [expect.objectContaining({ roleId: role.id, targetId: employment.id })],
      );
      expect(after.audits).toMatchObject([
        { action: first === "delete" ? "admin.role.delete" : "admin.role.assignment.create" },
      ]);
      expect(after.dirty).toMatchObject(first === "delete" ? [] : [{ userId: user.id, version: "1" }]);
    },
  );

  test("organization assignment scope no-op audits intent, change and delete each increment dirty once", async () => {
    const role = await seedRole();
    const { assignment, user } = await seedHolder(role.id, RoleAssignmentTargetType.Organization);
    const { service } = createCommand();
    expect(await service.updateAssignmentScope("ROLE", assignment.id, false)).toEqual({ changed: false, result: null });
    const noOp = await facts();
    expect(noOp.dirty).toEqual([]);
    expect(noOp.audits).toMatchObject([{ details: { changed: false } }]);
    expect(await service.updateAssignmentScope("ROLE", assignment.id, true)).toEqual({ changed: true, result: null });
    expect(await service.deleteAssignment("ROLE", assignment.id)).toEqual({
      changed: true,
      result: null,
    });
    const after = await facts();
    expect(after.assignments).toEqual([]);
    expect(after.dirty).toMatchObject([{ userId: user.id, version: "2" }]);
    expect(after.audits).toMatchObject([
      { details: { changed: false } },
      { details: { changed: true } },
      { details: { changed: true } },
    ]);
  });

  test("Role and assignment mutations roll back at either audit or Outbox failure", async () => {
    const role = await seedRole();
    const { assignment } = await seedHolder(role.id, RoleAssignmentTargetType.Organization);
    const before = await facts();
    const failingCommand = (stage: "audit" | "outbox", failure: Error) =>
      createCommand((tx) => ({
        ...(stage === "audit"
          ? { auditService: { recordAuditLog: failAfter(tx.auditService.recordAuditLog, failure) } }
          : {
              userDocumentInvalidation: {
                recordChanges: failAfter(tx.userDocumentInvalidation.recordChanges, failure),
              },
            }),
      }));
    for (const stage of ["audit", "outbox"] as const) {
      const sentinel = new Error(`injected ${stage}`);
      const { service, enqueueRebuildJobs } = failingCommand(stage, sentinel);
      for (const run of [
        () => service.updateRoleStatus("ROLE", RoleStatus.Pause),
        () => service.updateAssignmentScope("ROLE", assignment.id, true),
        () => service.deleteAssignment("ROLE", assignment.id),
      ]) {
        expect(await captureRejection(run())).toBe(sentinel);
        expect(await facts()).toEqual(before);
        expect(enqueueRebuildJobs).not.toHaveBeenCalled();
      }
    }

    await getPg().db.delete(roleAssignments);
    const unassigned = await facts();
    for (const stage of ["audit", "outbox"] as const) {
      const sentinel = new Error(`injected ${stage}`);
      const { service, enqueueRebuildJobs } = failingCommand(stage, sentinel);
      const error = await captureRejection(
        service.createAssignment("ROLE", {
          targetType: RoleAssignmentTargetType.Organization,
          orgCode: "ORG",
          includeDescendants: false,
        }),
      );
      expect(error).toBe(sentinel);
      expect(await facts()).toEqual(unassigned);
      expect(enqueueRebuildJobs).not.toHaveBeenCalled();
    }
  });

  test("zero-row Role and assignment writes fail closed without audit or publication", async () => {
    const role = await seedRole();
    const { assignment } = await seedHolder(role.id, RoleAssignmentTargetType.Organization);
    type Command = ReturnType<typeof createCommand>["service"];
    const newRole = { roleCode: "NEW", roleName: "New", clientCode: "test-client", status: RoleStatus.Enable };
    for (const [method, run] of [
      ["createRole", (service) => service.createRole(newRole)],
      ["updateRoleByCode", (service) => service.updateRole("ROLE", { roleName: "New" })],
      ["updateAssignmentScope", (service) => service.updateAssignmentScope("ROLE", assignment.id, true)],
      ["deleteAssignment", (service) => service.deleteAssignment("ROLE", assignment.id)],
      ["softDeleteRoleByCode", (service) => service.deleteRole("ROLE")],
      [
        "createAssignment",
        (service) =>
          service.createAssignment("ROLE", {
            targetType: RoleAssignmentTargetType.Organization,
            orgCode: "ORG",
          }),
      ],
    ] satisfies ReadonlyArray<
      readonly [keyof AdminRoleTransactionPorts["roleRepository"], (service: Command) => Promise<unknown>]
    >) {
      if (method === "softDeleteRoleByCode") await getPg().db.delete(roleAssignments);
      const { service } = createCommand(() => ({ roleRepository: { [method]: async () => null } }));
      const before = await facts();
      expect(await captureRejection(run(service))).toBeInstanceOf(Error);
      expect(await facts()).toEqual(before);
    }
  });

  test("requires an existing client before checking the role code during insert", async () => {
    await seedRole();
    const { service } = createCommand();
    const before = await facts();
    const error = await captureRejection(
      service.createRole({
        roleCode: "ROLE",
        roleName: "Duplicate",
        clientCode: "MISSING",
        status: RoleStatus.Enable,
      }),
    );
    expect(error).toBeInstanceOf(ClientNotFoundError);
    expect(await facts()).toEqual(before);
  });

  test("soft-deleted role codes remain occupied and real unknown constraints stay internal", async () => {
    await seedRole();
    const { service } = createCommand();
    const raw = await captureRejection(
      getPg().db.insert(roles).values({ roleCode: "ROLE", roleName: "Duplicate", clientId: 1 }),
    );
    expect(raw).toHaveProperty("cause");
    expect(extractPostgresError(raw)?.code).toBe("23505");
    await service.deleteRole("ROLE");
    expect(
      await captureRejection(
        service.createRole({
          roleCode: "ROLE",
          roleName: "New",
          clientCode: "test-client",
          status: RoleStatus.Enable,
        }),
      ),
    ).toBeInstanceOf(RoleCodeExistsError);
    await getPg().sql`create unique index role_test_name_unique on role(role_name)`;
    try {
      const before = await facts();
      const error = await captureRejection(
        service.createRole({
          roleCode: "OTHER",
          roleName: "ROLE",
          clientCode: "test-client",
          status: RoleStatus.Enable,
        }),
      );
      expect(error).not.toBeInstanceOf(RoleCodeExistsError);
      expect(extractPostgresError(error)).toEqual({
        code: "23505",
        constraint: "role_test_name_unique",
      });
      expect(await facts()).toEqual(before);
    } finally {
      await getPg().sql`drop index role_test_name_unique`;
    }
  });

  test("concurrent role creates reach independent writes and unique constraint maps loser to 409", async () => {
    await seedRole();
    let arrived = 0;
    const gate = Promise.withResolvers<void>();
    const { service } = createCommand((tx) => ({
      roleRepository: {
        createRole: async (input) => {
          if (++arrived === 2) gate.resolve();
          await gate.promise;
          return await tx.roleRepository.createRole(input);
        },
      },
    }));
    const results = await Promise.allSettled(
      ["First", "Second"].map((roleName) =>
        service.createRole({
          roleCode: "WINNER",
          roleName,
          clientCode: "test-client",
          status: RoleStatus.Enable,
        }),
      ),
    );
    expect(arrived).toBe(2);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.reason).toBeInstanceOf(RoleCodeExistsError);
    expect(rejected?.reason).toMatchObject({ httpStatus: 409, message: "角色编码已存在" });
    const after = await facts();
    expect(after.roles.filter((role) => role.roleCode === "WINNER")).toHaveLength(1);
    expect(after.audits).toHaveLength(1);
    expect(after.dirty).toEqual([]);
  });

  test("competing assignment creates retain unique constraint and exactly one audit/dirty", async () => {
    const role = await seedRole();
    const { user, employment } = await seedHolder(role.id);
    await getPg().db.delete(roleAssignments);
    let arrived = 0;
    const gate = Promise.withResolvers<void>();
    const { service } = createCommand((tx) => ({
      roleRepository: {
        createAssignment: async (input) => {
          if (++arrived === 2) gate.resolve();
          await gate.promise;
          return await tx.roleRepository.createAssignment(input);
        },
      },
    }));
    const results = await Promise.allSettled(
      [1, 2].map(() =>
        service.createAssignment("ROLE", {
          targetType: RoleAssignmentTargetType.Employment,
          employmentId: employment.id,
        }),
      ),
    );
    expect(arrived).toBe(2);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.reason).toBeInstanceOf(RoleAssignmentExistsError);
    expect(rejected?.reason).toMatchObject({ httpStatus: 409, message: "角色分配已存在" });
    const after = await facts();
    expect(after.assignments).toHaveLength(1);
    expect(after.audits).toHaveLength(1);
    expect(after.dirty).toMatchObject([{ userId: user.id, version: "1" }]);
  });

  test("assignment creation waits for uncommitted deletion; a repeated delete cannot delete its replacement", async () => {
    const role = await seedRole();
    const { assignment, employment, user } = await seedHolder(role.id);
    const createReady = Promise.withResolvers<void>();
    const allowCreate = Promise.withResolvers<void>();
    const removed = Promise.withResolvers<void>();
    const allowDeleteCommit = Promise.withResolvers<void>();
    const creating = createCommand((tx) => ({
      roleRepository: {
        createAssignment: async (input) => {
          createReady.resolve();
          await allowCreate.promise;
          return await tx.roleRepository.createAssignment(input);
        },
      },
    })).service;
    const createPending = creating.createAssignment("ROLE", {
      targetType: RoleAssignmentTargetType.Employment,
      employmentId: employment.id,
    });
    await Promise.race([createReady.promise, createPending]);
    const deleting = createCommand((tx) => ({
      roleRepository: {
        deleteAssignment: pauseAfter(tx.roleRepository.deleteAssignment, removed, allowDeleteCommit.promise),
      },
    })).service;
    const deletePending = deleting.deleteAssignment("ROLE", assignment.id);
    await Promise.race([removed.promise, deletePending]);
    const repeatedPending = createCommand().service.deleteAssignment("ROLE", assignment.id);
    try {
      await waitForPostgresLock(getPg().sql, "role_assignment");
      allowCreate.resolve();
      await waitForPostgresLock(getPg().sql, "role_assignment", 2);
    } finally {
      allowDeleteCommit.resolve();
      allowCreate.resolve();
      await Promise.allSettled([createPending, deletePending, repeatedPending]);
    }
    expect(await deletePending).toEqual({ changed: true, result: null });
    const created = await createPending;
    expect(created).toMatchObject({
      changed: true,
      result: { targetId: employment.id },
    });
    expect(created.result.id).not.toBe(assignment.id);
    expect(await captureRejection(repeatedPending)).toBeInstanceOf(RoleAssignmentTargetNotFoundError);
    const after = await facts();
    expect(after.assignments).toHaveLength(1);
    expect(after.assignments[0]!.id).toBe(created.result.id);
    expect(after.audits).toHaveLength(2);
    expect(after.dirty).toMatchObject([{ userId: user.id, version: "2" }]);
  });
});
