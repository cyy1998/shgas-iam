import { expect, test } from "bun:test";
import { createDelegationService } from "@backend/directory/delegation";
import { bindEmploymentParticipants } from "@backend/directory/employment/admin";
import { createCreateEmploymentUseCase } from "@backend/directory/employment/internal/create";
import { createTransferEmploymentUseCase } from "@backend/directory/employment/internal/transfer";
import { createOrganizationAdmin } from "@backend/directory/organization/admin";
import { createPositionAdmin } from "@backend/directory/position/admin";
import type { SourceTx } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import {
  organizationResponsibilityAssignments as assignments,
  auditLogs,
  clientDelegations,
  employments,
  organizations,
  positions,
  users,
} from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedClient,
  seedDefaultOrganizationResponsibilityTypes,
  seedEmployment,
  seedOrganization,
  seedPosition,
  seedUser,
} from "@backend/platform/db/testing/seed";
import { createAdminAuditWriter } from "@backend/platform/runtime/audit";
import { createAdminApiRepositories } from "@backend/surfaces/admin/bootstrap";
import { createOrganizationAdapter } from "@backend/surfaces/admin/routes/admin/organization/organization.adapter";
import { createPositionAdapter } from "@backend/surfaces/admin/routes/admin/position/position.adapter";
import { createTestAdminCallerContext } from "@backend/surfaces/admin/testing/admin-authorization";
import {
  OrganizationResponsibilityAssignmentStatus as AssignmentStatus,
  ClientDelegationStatus,
  EmploymentStatus,
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationType,
} from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  createTestAdminPolicy,
  createTestSourceCommandDependencies,
  failAfter,
  seedHrActor,
} from "../support/admin-harness";
import { waitForPostgresLock } from "../support/postgres-lock";
import { expectUserRebuild, useDocumentQueue } from "../support/user-document-workflow";

const batchAudit = z.object({ batchId: z.uuid() });
const harness = useDrizzlePostgresTestHarness();
const boss = useDocumentQueue(harness);

function dependencies() {
  return createTestSourceCommandDependencies({
    sourceDb: harness().db,
    boss: boss(),
    clock: { nowDate: () => new Date("2026-09-07T00:00:00Z") },
  });
}

function caller(actor?: Awaited<ReturnType<typeof seedHrActor>>, source = dependencies()) {
  const { db } = harness();
  const repositories = createAdminApiRepositories(db);
  const context = createTestAdminCallerContext({
    actor,
    roles: actor?.roles,
    authorizationPolicy: createTestAdminPolicy(db),
  });
  const organizationService = createOrganizationAdmin({
    ...source,
    organizationRepository: repositories.organization,
    customAttributeDefinitions: repositories.customAttribute,
    responsibilityReader: repositories.organizationResponsibility,
  });
  const positionService = createPositionAdmin(source, {
    positionRepository: repositories.position,
    customAttributeDefinitions: repositories.customAttribute,
  });
  return {
    org: createOrganizationAdapter({ organizationService }).organizationAdminRouter.createCaller(context),
    pos: createPositionAdapter({ positionService }).positionAdminRouter.createCaller(context),
  };
}

async function fixture() {
  const { db } = harness();
  const root = await seedOrganization(db);
  const org = await seedOrganization(db, { parentId: root.id });
  const other = await seedOrganization(db);
  const pos = await seedPosition(db);
  const otherPos = await seedPosition(db);
  const user = await seedUser(db);
  const outside = await seedUser(db);
  const local = await seedEmployment(db, { orgId: org.id, posId: pos.id, userId: user.id, isPrimary: true });
  const remote = await seedEmployment(db, { orgId: other.id, posId: otherPos.id, userId: outside.id });
  await seedDefaultOrganizationResponsibilityTypes(db);
  async function assign(employmentId: number, targetOrganizationId: number, status = AssignmentStatus.Enable) {
    await db.insert(assignments).values({
      employmentId,
      targetOrganizationId,
      typeCode: "supervising",
      openCardinality: OrganizationResponsibilityAssignmentCardinality.Multiple,
      status,
      startTime: new Date("2026-08-01"),
    });
  }
  async function delegate() {
    const client = await seedClient(db);
    await db.insert(clientDelegations).values(
      [2000, 2030, 2040].map((year, index) => ({
        delegatorUserId: user.id,
        delegateeUserId: outside.id,
        organizationScopeId: org.id,
        clientId: client.id,
        startTime: new Date(year, 0, 1),
        endTime: new Date(year, 1, 1),
        status: index === 2 ? ClientDelegationStatus.Pause : ClientDelegationStatus.Enable,
      })),
    );
  }
  return {
    db,
    root,
    org,
    other,
    pos,
    otherPos,
    user,
    outside,
    local,
    remote,
    assign,
    delegate,
    target: { orgCode: org.orgCode, targetId: org.id },
    position: { posCode: pos.posCode, targetId: pos.id },
  };
}

test("one confirmation ends the union of incoming and held assignments once, preserving other tenures and accounts", async () => {
  const { db, target, org, other, user, outside, local, remote, assign, delegate, pos, otherPos } = await fixture();
  await assign(local.id, org.id);
  await assign(local.id, other.id, AssignmentStatus.Pause);
  await assign(remote.id, org.id);
  await assign(remote.id, other.id);
  await delegate();
  const pending = await seedEmployment(db, {
    orgId: org.id,
    posId: otherPos.id,
    userId: user.id,
    status: EmploymentStatus.Pending,
    startTime: "2030-01-01",
  });
  await seedEmployment(db, { orgId: org.id, posId: pos.id, userId: outside.id, status: EmploymentStatus.Pause });
  const history = await seedEmployment(db, {
    orgId: org.id,
    posId: pos.id,
    userId: user.id,
    status: EmploymentStatus.Disable,
    endTime: "2020-01-01",
  });
  const api = caller().org;
  expect(await captureRejection(api.delete({ orgCode: org.orgCode }))).toMatchObject({ code: "CONFLICT" });
  const preview = await api.previewDelete(target);
  if (preview.state !== "ready") throw new Error("expected executable preview");
  expect(preview.employments.map((row) => row.status)).toEqual([
    EmploymentStatus.Enable,
    EmploymentStatus.Pending,
    EmploymentStatus.Pause,
  ]);
  expect(preview.employments[0]?.isPrimary).toBe(true);
  expect(preview.assignments.map((row) => row.employmentId)).toEqual([local.id, local.id, remote.id]);
  expect(preview.delegations).toHaveLength(3);
  expect(await db.select().from(auditLogs)).toEqual([]);
  expect(await api.confirmDelete({ ...target, version: preview.version })).toEqual({ changed: true, result: null });
  expect(await db.query.organizations.findFirst({ where: { id: org.id } })).toMatchObject({ isDelete: true });
  expect(await db.query.employments.findFirst({ where: { id: local.id } })).toMatchObject({
    status: EmploymentStatus.Disable,
    isPrimary: false,
  });
  expect(await db.query.employments.findFirst({ where: { id: pending.id } })).toMatchObject({
    startTime: null,
    endTime: "2026-09-07",
  });
  expect(await db.query.employments.findFirst({ where: { id: remote.id } })).toEqual(remote);
  expect(await db.query.employments.findFirst({ where: { id: history.id } })).toEqual(history);
  expect(await db.select().from(users).orderBy(users.id)).toEqual([user, outside]);
  expect((await db.select().from(assignments).orderBy(assignments.id)).map((row) => row.status)).toEqual([
    AssignmentStatus.Disable,
    AssignmentStatus.Disable,
    AssignmentStatus.Disable,
    AssignmentStatus.Enable,
  ]);
  expect(
    (await db.select().from(clientDelegations)).every((row) => row.status === ClientDelegationStatus.Disable),
  ).toBe(true);
  const audits = await db.select().from(auditLogs).orderBy(auditLogs.id);
  expect(audits).toHaveLength(10);
  expect(audits.every((row) => row.eventTime.toISOString() === "2026-09-07T00:00:00.000Z")).toBe(true);
  expect(
    audits.find((row) => row.action === "admin.employment.end" && row.targetId === local.id)?.details,
  ).toMatchObject({
    username: user.username,
    userName: user.name,
    orgCode: org.orgCode,
    orgName: org.orgName,
    posCode: pos.posCode,
    posName: pos.posName,
    status: local.status,
    endTime: "2026-09-07",
  });
  expect(audits.find((row) => row.action === "admin.delegation.update")?.details).toMatchObject({
    clientId: preview.delegations[0]?.clientId,
    delegatorUserId: user.id,
    delegateeUserId: outside.id,
    organizationScopeId: org.id,
  });
  const summary = audits.at(-1);
  expect(summary).toMatchObject({
    action: "admin.organization.delete",
    details: { endedEmployments: 3, endedAssignments: 3, endedDelegations: 3 },
  });
  if (!summary) throw new Error("Missing deletion summary");
  const { batchId } = batchAudit.parse(summary.details);
  for (const audit of audits.slice(0, -1))
    expect(audit.details).toMatchObject({ cause: { batchId, id: org.id, kind: "organization" } });
  await expectUserRebuild(db, user.id);
  await expectUserRebuild(db, outside.id);
});

test.each(["incoming", "outgoing", "delegation"])(
  "HR cannot inspect or submit restricted %s relationships",
  async (kind) => {
    const { db, root, org, other, target, local, remote, assign, delegate, position } = await fixture();
    const hr = caller(await seedHrActor(db, [root.id]));
    const initial = await hr.org.previewDelete(target);
    expect(initial.state).toBe("ready");
    if (kind === "incoming") await assign(remote.id, org.id);
    if (kind === "outgoing") await assign(local.id, other.id);
    if (kind === "delegation") await delegate();
    const full = await caller().org.previewDelete(target);
    if (full.state !== "ready") throw new Error("expected full administrator preview");
    const preview = await hr.org.previewDelete(target);
    expect(preview).toEqual({ state: "blocked", reason: "restricted", target: full.target });
    expect(await captureRejection(hr.org.confirmDelete({ ...target, version: full.version }))).toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await captureRejection(hr.pos.previewDelete(position))).toMatchObject({ code: "FORBIDDEN" });
    expect(await captureRejection(hr.pos.confirmDelete({ ...position, version: full.version }))).toMatchObject({
      code: "FORBIDDEN",
    });
    expect(await captureRejection(hr.org.previewDelete({ orgCode: other.orgCode, targetId: other.id }))).toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await db.select().from(auditLogs)).toEqual([]);
  },
);

test("HR can end a cross-root assignment only while both roots remain authorized", async () => {
  const { db, root, other, org, target, remote, assign } = await fixture();
  await assign(remote.id, org.id);
  const actor = await seedHrActor(db, [root.id, other.id]);
  const api = caller(actor).org;
  const preview = await api.previewDelete(target);
  if (preview.state !== "ready") throw new Error("expected both roots");
  await db.update(employments).set({ status: EmploymentStatus.Pause }).where(eq(employments.userId, actor.userId));
  expect(await captureRejection(api.confirmDelete({ ...target, version: preview.version }))).toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await db.select().from(auditLogs)).toEqual([]);
});

test("a position preview cannot be reused after a same-count replacement, then ends only the new selection", async () => {
  const { db, position, local, pos, user, org, remote, assign, other } = await fixture();
  const api = caller().pos;
  const preview = await api.previewDelete(position);
  if (preview.state !== "ready") throw new Error("expected executable preview");
  await db
    .update(employments)
    .set({ status: EmploymentStatus.Disable, isPrimary: false })
    .where(eq(employments.id, local.id));
  const replacement = await seedEmployment(db, { orgId: org.id, posId: pos.id, userId: user.id, isPrimary: true });
  expect(await captureRejection(api.confirmDelete({ ...position, version: preview.version }))).toMatchObject({
    cause: { code: DirectoryErrorCode.DeletionPreviewExpired },
  });
  await assign(replacement.id, other.id);
  const refreshed = await api.previewDelete(position);
  if (refreshed.state !== "ready") throw new Error("expected executable preview");
  expect(refreshed.assignments).toHaveLength(1);
  await api.confirmDelete({ ...position, version: refreshed.version });
  expect(await db.select().from(positions).where(eq(positions.id, pos.id))).toMatchObject([{ isDelete: true }]);
  expect(await db.query.employments.findFirst({ where: { id: replacement.id } })).toMatchObject({
    status: EmploymentStatus.Disable,
  });
  expect(await db.query.employments.findFirst({ where: { id: remote.id } })).toEqual(remote);
  expect(await db.select().from(assignments)).toMatchObject([{ status: AssignmentStatus.Disable }]);
  const logs = await db.select().from(auditLogs).orderBy(auditLogs.id);
  expect(logs).toHaveLength(3);
  const { batchId } = batchAudit.parse(logs.at(-1)?.details);
  expect(logs.at(-1)).toMatchObject({
    action: "admin.position.delete",
    targetId: pos.id,
    details: { endedEmployments: 1, endedAssignments: 1, endedDelegations: 0 },
  });
  for (const log of logs.slice(0, -1)) {
    expect(log.details).toMatchObject({ cause: { batchId, kind: "position", id: pos.id } });
  }
  await expectUserRebuild(db, user.id);
});

test("confirmation deletes a vacant position without ending any relationships", async () => {
  const { db } = harness();
  const pos = await seedPosition(db);
  const target = { posCode: pos.posCode, targetId: pos.id };
  const api = caller().pos;
  const preview = await api.previewDelete(target);
  if (preview.state !== "ready") throw new Error("Expected ready preview");
  expect(preview).toMatchObject({ employments: [], assignments: [], delegations: [], includesOwnEmployment: false });
  await api.confirmDelete({ ...target, version: preview.version });
  expect(await db.select().from(positions)).toMatchObject([{ id: pos.id, isDelete: true }]);
  expect(await db.select().from(auditLogs)).toMatchObject([
    { action: "admin.position.delete", details: { endedEmployments: 0, endedAssignments: 0, endedDelegations: 0 } },
  ]);
});

test("no relationships requires one confirmation, children and reused codes invalidate the old preview", async () => {
  const { db } = harness();
  const api = caller().org;
  const org = await seedOrganization(db);
  const target = { orgCode: org.orgCode, targetId: org.id };
  const preview = await api.previewDelete(target);
  if (preview.state !== "ready") throw new Error("expected executable preview");
  expect(preview).toMatchObject({ employments: [], assignments: [], delegations: [] });
  await api.confirmDelete({ ...target, version: preview.version });
  const replacement = await seedOrganization(db, { orgCode: org.orgCode });
  expect(await captureRejection(api.confirmDelete({ ...target, version: preview.version }))).toMatchObject({
    code: "CONFLICT",
  });
  const next = { ...target, targetId: replacement.id };
  expect(await captureRejection(api.confirmDelete({ ...next, version: preview.version }))).toMatchObject({
    code: "CONFLICT",
  });
  await seedOrganization(db, { parentId: replacement.id });
  expect(await api.previewDelete(next)).toMatchObject({ state: "blocked", reason: "children" });
  expect(await captureRejection(api.confirmDelete({ ...next, version: preview.version }))).toMatchObject({
    code: "CONFLICT",
  });
});

test("a late document failure rolls back every relationship, audit, job and deletion", async () => {
  const { db, target, org, local, assign, delegate } = await fixture();
  await assign(local.id, org.id);
  await delegate();
  const source = dependencies();
  const api = caller(undefined, {
    ...source,
    recordOrganizationDocumentChanges: failAfter(
      source.recordOrganizationDocumentChanges,
      new Error("queue unavailable"),
    ),
  }).org;
  const preview = await api.previewDelete(target);
  if (preview.state !== "ready") throw new Error("expected executable preview");
  expect(await captureRejection(api.confirmDelete({ ...target, version: preview.version }))).toMatchObject({
    code: "INTERNAL_SERVER_ERROR",
  });
  expect(await db.select().from(organizations).where(eq(organizations.id, org.id))).toEqual([org]);
  expect(await db.query.employments.findFirst({ where: { id: local.id } })).toEqual(local);
  expect(await db.select().from(assignments)).toMatchObject([{ status: AssignmentStatus.Enable }]);
  expect((await db.select().from(clientDelegations)).some((row) => row.status === ClientDelegationStatus.Disable)).toBe(
    false,
  );
  expect(await db.select().from(auditLogs)).toEqual([]);
  expect(await db.query.userDocuments.findMany()).toEqual([]);
});

test("new employments, children and delegations cannot attach to a concurrently deleted organization", async () => {
  const { db, org, pos, target, outside, user } = await fixture();
  const client = await seedClient(db);
  const delegations = createDelegationService({
    db,
    recordAudit: async (tx, event) => createAdminAuditWriter(createAuditRepository(tx)).recordAuditLog(event),
  });
  const source = dependencies();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const api = caller(undefined, {
    ...source,
    async recordOrganizationDocumentChanges(tx, changes) {
      await source.recordOrganizationDocumentChanges(tx, changes);
      reached.resolve();
      await release.promise;
    },
  }).org;
  const preview = await api.previewDelete(target);
  if (preview.state !== "ready") throw new Error("expected executable preview");
  const deleting = api.confirmDelete({ ...target, version: preview.version });
  await Promise.race([reached.promise, deleting]);
  const creating = captureRejection(
    createCreateEmploymentUseCase(source).execute({
      username: outside.username,
      posCode: pos.posCode,
      orgCode: org.orgCode,
    }),
  );
  const child = captureRejection(
    api.create({
      orgCode: "NEW-CHILD",
      orgName: "Child",
      orgType: OrganizationType.Department,
      parentCode: org.orgCode,
    }),
  );
  const delegation = captureRejection(
    delegations.create(
      {
        clientId: client.id,
        delegatorUsername: user.username,
        delegateeUsername: outside.username,
        orgCode: org.orgCode,
        startTime: new Date("2026-09-06T00:00:00Z"),
        endTime: new Date("2026-09-08T00:00:00Z"),
      },
      { kind: "all" },
      { actionPrefix: "admin", actor: { actorType: "user", actorUserId: user.id } },
    ),
  );
  try {
    await waitForPostgresLock(harness().sql, "organization", 3);
  } finally {
    release.resolve();
    await Promise.allSettled([deleting, creating, child, delegation]);
  }
  expect(await deleting).toEqual({ changed: true, result: null });
  expect(await creating).toMatchObject({ code: DirectoryErrorCode.OrganizationNotFound });
  expect(await child).toMatchObject({ code: "NOT_FOUND" });
  expect(await delegation).toMatchObject({ code: DirectoryErrorCode.OrganizationNotFound });
  expect(await db.select().from(clientDelegations)).toEqual([]);
  expect(await db.select().from(organizations).where(eq(organizations.parentId, org.id))).toEqual([]);
  expect(await db.select().from(employments).where(eq(employments.orgId, org.id))).toMatchObject([
    { status: EmploymentStatus.Disable },
  ]);
});

test("an HR administrator can confirm cross-root assignments inside the union of managed roots", async () => {
  const { db, root, other, org, target, remote, local, assign } = await fixture();
  await assign(remote.id, org.id);
  await assign(local.id, other.id);
  const api = caller(await seedHrActor(db, [root.id, other.id])).org;
  const preview = await api.previewDelete(target);
  if (preview.state !== "ready") throw new Error("expected both roots");
  expect(preview.assignments).toHaveLength(2);
  await api.confirmDelete({ ...target, version: preview.version });
  expect(await db.query.employments.findFirst({ where: { id: remote.id } })).toEqual(remote);
  expect((await db.select().from(assignments)).map((row) => row.status)).toEqual([
    AssignmentStatus.Disable,
    AssignmentStatus.Disable,
  ]);
});

test("a changed primary flag invalidates the preview even if all identities are unchanged", async () => {
  const { db, target, local } = await fixture();
  const api = caller().org;
  const preview = await api.previewDelete(target);
  if (preview.state !== "ready") throw new Error("expected executable preview");
  await db.update(employments).set({ isPrimary: false }).where(eq(employments.id, local.id));
  expect(await captureRejection(api.confirmDelete({ ...target, version: preview.version }))).toMatchObject({
    cause: { code: DirectoryErrorCode.DeletionPreviewExpired },
  });
  expect(await db.select().from(auditLogs)).toEqual([]);
});

test("ended employments remain readable by original identity after organization and position codes are reused", async () => {
  const { db, local, user, org, pos, target, position, other } = await fixture();
  const api = caller();
  const preview = await api.org.previewDelete(target);
  if (preview.state !== "ready") throw new Error("expected executable preview");
  await api.org.confirmDelete({ ...target, version: preview.version });
  await api.pos.delete({ posCode: position.posCode });
  await seedOrganization(db, { orgCode: org.orgCode, orgName: "Replacement organization" });
  await seedPosition(db, { posCode: pos.posCode, posName: "Replacement position" });

  const reader = createAdminApiRepositories(db).employment;
  const history = {
    id: local.id,
    status: EmploymentStatus.Disable,
    position: { id: pos.id, posName: pos.posName },
    organization: { assignedOrg: { id: org.id, orgName: org.orgName } },
  };
  expect(await reader.getEmploymentByIdForAdmin(local.id)).toMatchObject(history);
  expect(await reader.getEmploymentByIdForAdmin(local.id, { organizationIds: [other.id] })).toBeNull();
  expect(await reader.getAllEmploymentsByUserIdForAdmin(user.id, user, true)).toMatchObject([history]);
  expect(await reader.getAllEmploymentsByUserIdForAdmin(user.id, user, false)).toEqual([]);
  for (const text of [pos.posName, org.orgName]) {
    const page = await reader.searchEmploymentsFuzzyForAdminPaged({
      pageNum: 1,
      pageSize: 10,
      conditions: {
        fuzzyConditions: { text },
        exactConditions: { usernames: [user.username], statuses: [EmploymentStatus.Disable] },
      },
    });
    expect(page).toMatchObject({ total: 1, rows: [history] });
  }
});

test("an ended tenure on a deleted position is visible only to full administrators across HR read paths", async () => {
  const { db, org, user, position, local } = await fixture();
  const api = caller().pos;
  const preview = await api.previewDelete(position);
  if (preview.state !== "ready") throw new Error("Expected ready preview");
  await api.confirmDelete({ ...position, version: preview.version });
  const reader = createAdminApiRepositories(db).employment;
  const scope = { organizationIds: [org.id] };
  expect(await reader.getEmploymentByIdForAdmin(local.id)).toMatchObject({ status: EmploymentStatus.Disable });
  expect(await reader.getEmploymentByIdForAdmin(local.id, scope)).toBeNull();
  expect(await reader.getAllEmploymentsByUserIdForAdmin(user.id, user, false)).toEqual([]);
  expect(
    await reader.searchEmploymentsFuzzyForAdminPaged(
      {
        pageNum: 1,
        pageSize: 10,
        conditions: {
          fuzzyConditions: {},
          exactConditions: { usernames: [user.username], statuses: [EmploymentStatus.Disable] },
        },
      },
      scope,
    ),
  ).toEqual({ rows: [], total: 0 });
});

test.each(["transfer", "new primary"])(
  "an in-flight %s in the same organization requires a fresh deletion review",
  async (operation) => {
    const { local, user, org, otherPos, target } = await fixture();
    const api = caller().org;
    const preview = await api.previewDelete(target);
    if (preview.state !== "ready") throw new Error("Expected ready preview");
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    function beforeInsert(tx: SourceTx) {
      const participants = bindEmploymentParticipants(tx);
      return {
        ...participants,
        employmentStore: {
          ...participants.employmentStore,
          async createEmploymentRecord(
            input: Parameters<typeof participants.employmentStore.createEmploymentRecord>[0],
          ) {
            waiting.resolve();
            await release.promise;
            return participants.employmentStore.createEmploymentRecord(input);
          },
        },
      };
    }
    const write =
      operation === "transfer"
        ? createTransferEmploymentUseCase(dependencies(), beforeInsert).execute({
            employmentId: local.id,
            newOrgCode: org.orgCode,
            newPosCode: otherPos.posCode,
            isPrimary: true,
          })
        : createCreateEmploymentUseCase(dependencies(), beforeInsert).execute({
            username: user.username,
            orgCode: org.orgCode,
            posCode: otherPos.posCode,
            isPrimary: true,
          });
    await Promise.race([write, waiting.promise]);
    const timeout = setTimeout(() => release.resolve(), 5000);
    try {
      expect(await api.previewDelete(target)).toEqual(preview);
      const error = await captureRejection(api.confirmDelete({ ...target, version: preview.version }));
      expect(error).toMatchObject({ code: "CONFLICT", cause: { code: DirectoryErrorCode.DeletionPreviewExpired } });
    } finally {
      clearTimeout(timeout);
      release.resolve();
      await Promise.allSettled([write]);
    }
    expect(await write).toMatchObject({ changed: true });
    const refreshed = await api.previewDelete(target);
    if (refreshed.state !== "ready") throw new Error("Expected refreshed preview");
    expect(refreshed.employments).toContainEqual(expect.objectContaining({ posId: otherPos.id, isPrimary: true }));
  },
);
