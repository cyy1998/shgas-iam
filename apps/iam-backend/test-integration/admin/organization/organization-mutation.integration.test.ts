import { describe, expect, mock, test } from "bun:test";
import {
  OrganizationCodeExistsError,
  OrganizationCreateDtoSchema,
  OrganizationHasChildrenError,
  OrganizationHasEmploymentError,
  OrganizationHasOpenResponsibilityAssignmentError,
  OrganizationNotFoundError,
  OrganizationUpdateDtoSchema,
} from "@backend/directory/domain/organization";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "@backend/documents/core/organization";
import {
  createOrganizationDocumentProcessor,
  type OrganizationRebuildJobPayload,
} from "@backend/documents/core/organization/worker";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import {
  auditLogs,
  clientDelegations,
  employments,
  organizationClosures,
  organizationDocumentOutboxEntries,
  organizationDocumentRebuildStates,
  organizationDocuments,
  organizationResponsibilityAssignments,
  organizations,
  userDocumentRebuildStates,
} from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedEmployment,
  seedOrganization as seedOrganizationRow,
  seedPosition,
  seedUser,
} from "@backend/platform/db/testing/seed";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createAdminApiRepositories } from "@backend/surfaces/admin/composition/repositories";
import type { AdminOrganizationTransactionPorts } from "@backend/surfaces/admin/services/organization/organization.service";
import { createOrganizationService } from "@backend/surfaces/admin/services/organization/organization.service";
import {
  EmploymentStatus,
  OrganizationLevel,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationResponsibilityTypeCode,
  OrganizationStatus,
  OrganizationType,
  UserType,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { eq } from "drizzle-orm";
import {
  createDocumentCommandUnitOfWork,
  createTestAdminPolicy,
  failAfter,
  seedHrActor,
} from "../support/admin-harness";
import { waitForPostgresLock } from "../support/postgres-lock";

const getHarness = useDrizzlePostgresTestHarness();

function createCommand(
  decorate: (tx: AdminOrganizationTransactionPorts) => AdminOrganizationTransactionPorts = (tx) => tx,
  enqueueRebuildJobs = mock(async () => ({ enqueued: 1, jobIds: ["organization-job"] })),
) {
  const warn = mock(() => undefined);
  const repositories = createAdminApiRepositories(getHarness().db);
  const uow = createDocumentCommandUnitOfWork({
    sourceDb: getHarness().db,
    clock: { nowDate: () => new Date("2026-09-07T00:00:00Z") },
    enqueueRebuildJobs,
    warn,
  });
  return {
    enqueueRebuildJobs,
    warn,
    service: createOrganizationService({
      organizationRepository: repositories.organization,
      customAttributeDefinitions: repositories.customAttribute,
      responsibilityReader: repositories.organizationResponsibility,
      uow: mapUnitOfWork(uow, (tx) =>
        decorate({
          organizationRepository: tx.repositories.organization,
          customAttributeDefinitions: tx.repositories.customAttribute,
          auditService: tx.auditService,
          responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
          userDocumentInvalidation: tx.userDocumentInvalidation,
          organizationDocumentInvalidation: tx.organizationDocumentInvalidation,
        }),
      ),
    }),
  };
}

function afterWrite<Args extends unknown[], Result>(
  write: (...args: Args) => Promise<Result>,
  wait: () => Promise<void>,
) {
  return async (...args: Args) => {
    const result = await write(...args);
    await wait();
    return result;
  };
}

function departmentInput(
  orgCode: string,
  orgName: string,
): Parameters<ReturnType<typeof createOrganizationService>["setOrganization"]>[0] {
  return {
    orgCode,
    orgName,
    path: "",
    level: OrganizationLevel.One,
    orgType: OrganizationType.Department,
    status: OrganizationStatus.Enable,
  };
}

function parseOrganization(orgCode: string, orgName: string, orgType: OrganizationType, parentCode?: string) {
  return OrganizationCreateDtoSchema.parse({ orgCode, orgName, orgType, parentCode });
}

function seedOrganization(orgCode = "ORGANIZATION", parentId?: number) {
  return seedOrganizationRow(getHarness().db, { orgCode, parentId });
}

test("an expired open direct Delegation blocks Organization deletion until explicitly ended", async () => {
  const organization = await seedOrganization();
  const [delegation] = await getHarness()
    .db.insert(clientDelegations)
    .values({
      delegatorUserId: 900,
      delegateeUserId: 901,
      clientId: 900,
      organizationScopeId: organization.id,
      startTime: new Date("2000-01-01"),
      endTime: new Date("2001-01-01"),
    })
    .returning();
  const command = createCommand();
  expect(await captureRejection(command.service.deleteOrganization(organization.orgCode))).toMatchObject({
    code: "ORG.HAS_OPEN_DELEGATION",
    httpStatus: 409,
  });
  await getHarness().db.update(clientDelegations).set({ status: 3 }).where(eq(clientDelegations.id, delegation!.id));
  const result = await command.service.deleteOrganization(organization.orgCode);
  expect(result).toEqual({ changed: true, result: null });
});

async function seedOrganizationHolder(organizationId: number, status = EmploymentStatus.Enable) {
  const user = await seedUser(getHarness().db, { username: "holder", name: "Holder", userType: UserType.Formal });
  const position = await seedPosition(getHarness().db, { posCode: "POSITION", posName: "Position" });
  await seedEmployment(getHarness().db, {
    userId: user.id,
    orgId: organizationId,
    posId: position.id,
    status,
    startTime: "2026-08-01",
  });
  return user;
}

async function facts() {
  return {
    organizations: await getHarness().db.select().from(organizations).orderBy(organizations.id),
    closures: await getHarness()
      .db.select()
      .from(organizationClosures)
      .orderBy(organizationClosures.ancestorId, organizationClosures.descendantId),
    audits: await getHarness().db.select().from(auditLogs).orderBy(auditLogs.id),
    dirty: await getHarness().db.select().from(userDocumentRebuildStates),
    searchChanges: await getHarness().db.select().from(organizationDocumentOutboxEntries),
    searchDirty: await getHarness().db.select().from(organizationDocumentRebuildStates),
    searchDocuments: await getHarness().db.select().from(organizationDocuments),
  };
}

async function publishOrganizationChanges() {
  const rebuilds: OrganizationRebuildJobPayload[] = [];
  const processor = createOrganizationDocumentProcessor({
    db: getHarness().db,
    jobProducer: {
      async enqueueOutboxEntries() {
        return { enqueued: 0 };
      },
      async enqueueRebuilds(payloads) {
        rebuilds.push(...payloads);
        return { enqueued: payloads.length };
      },
    },
  });
  const changes = await getHarness()
    .db.select()
    .from(organizationDocumentOutboxEntries)
    .where(eq(organizationDocumentOutboxEntries.status, "pending"));
  for (const change of changes) await processor.processOutbox({ outboxId: change.id });
  for (const payload of rebuilds) await processor.processRebuild(payload);
}

async function searchOrganizations(codes: string[]) {
  const { items } = await createOrganizationDocumentQueryService({
    repository: createOrganizationDocumentQueryRepository(getHarness().db),
  }).search({
    filter: { field: "code", op: "in", value: codes },
    select: ["code", "name", "type", "status", "level", "isVirtual", "isEntity", "path"],
  });
  return items;
}

describe("Organization mutations through production PostgreSQL UnitOfWork", () => {
  test("publishes an Admin-created organization without members or roles after source commit", async () => {
    const { service } = createCommand();
    expect(await service.setOrganization(parseOrganization("NEW", "New", OrganizationType.Company))).toMatchObject({
      changed: true,
      result: { orgCode: "NEW", status: OrganizationStatus.Enable },
    });
    expect(await searchOrganizations(["NEW"])).toEqual([]);
    await publishOrganizationChanges();
    expect(await searchOrganizations(["NEW"])).toMatchObject([
      {
        code: "NEW",
        name: "New",
        type: OrganizationType.Company,
        status: OrganizationStatus.Enable,
        level: 1,
        path: [{ code: "NEW", name: "New", type: OrganizationType.Company, level: 1, distanceToTarget: 0 }],
      },
    ]);
  });

  test("publishes Pause and Disable then removes an Admin-deleted organization without hiding its old document early", async () => {
    const { service } = createCommand();
    await service.setOrganization(parseOrganization("NEW", "New", OrganizationType.Company));
    await publishOrganizationChanges();
    for (const status of [OrganizationStatus.Pause, OrganizationStatus.Disable]) {
      const result = await service.updateOrganizationStatus("NEW", status);
      expect(result).toEqual({ changed: true, result: null });
      await publishOrganizationChanges();
      expect(await searchOrganizations(["NEW"])).toMatchObject([{ code: "NEW", status }]);
    }
    expect(await service.deleteOrganization("NEW")).toEqual({ changed: true, result: null });
    expect(await searchOrganizations(["NEW"])).toMatchObject([{ code: "NEW", status: OrganizationStatus.Disable }]);
    await publishOrganizationChanges();
    expect(await searchOrganizations(["NEW"])).toEqual([]);
    const persisted = await facts();
    expect(persisted.searchDirty).toMatchObject([{ version: "4", status: "processed" }]);
    expect(persisted.searchDocuments).toMatchObject([
      {
        schemaVersion: 2,
        sourceVersion: "4",
        searchVisible: false,
        code: null,
        name: null,
        type: null,
        level: null,
        status: null,
        isVirtual: null,
        isEntity: null,
        path: null,
        customAttributes: null,
        pathCodes: null,
      },
    ]);
    expect(persisted.organizations).toMatchObject([{ isDelete: true }]);
  });

  test("reports all real fields in a mixed Admin patch and keeps same-value ancestor fields at self scope", async () => {
    const { service } = createCommand();
    await service.setOrganization(parseOrganization("ROOT", "Root", OrganizationType.Company));
    await service.setOrganization(parseOrganization("CHILD", "Child", OrganizationType.Department, "ROOT"));
    await publishOrganizationChanges();
    await service.updateOrganization("ROOT", {
      orgCode: "RENAMED",
      orgName: "Renamed root",
      orgType: OrganizationType.Department,
      status: OrganizationStatus.Pause,
    });
    await publishOrganizationChanges();
    expect(await searchOrganizations(["RENAMED", "CHILD"])).toMatchObject([
      {
        code: "RENAMED",
        name: "Renamed root",
        type: OrganizationType.Department,
        status: OrganizationStatus.Pause,
      },
      {
        code: "CHILD",
        path: [
          { code: "RENAMED", name: "Renamed root", type: OrganizationType.Department, level: 1, distanceToTarget: 1 },
          { code: "CHILD", level: 2, distanceToTarget: 0 },
        ],
      },
    ]);
    const before = await facts();
    await service.updateOrganization("RENAMED", {
      orgCode: "RENAMED",
      orgName: "Renamed root",
      orgType: OrganizationType.Department,
      status: OrganizationStatus.Disable,
    });
    await publishOrganizationChanges();
    const after = await facts();
    expect(after.searchDocuments.find((row) => row.organizationId === 2)).toEqual(
      before.searchDocuments.find((row) => row.organizationId === 2),
    );
    expect(await searchOrganizations(["RENAMED"])).toMatchObject([{ status: OrganizationStatus.Disable }]);
  });
  for (const actor of ["scoped-outside", "full-outside", "scoped-inside"] as const) {
    test(`${actor} classifies a real code race after rollback without leaking an outside organization`, async () => {
      const parent = await seedOrganization("PARENT");
      await seedOrganization("OTHER", actor === "scoped-inside" ? parent.id : undefined);
      const prechecked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const service = createCommand((tx) => ({
        ...tx,
        organizationRepository: {
          ...tx.organizationRepository,
          getAnyOrganizationByCode: async (code) => {
            const row = await tx.organizationRepository.getAnyOrganizationByCode(code);
            if (code === "RACED") {
              prechecked.resolve();
              await release.promise;
            }
            return row;
          },
        },
      })).service;
      const denyMutation = mock((input: { concealExistence?: boolean }) => {
        if (input.concealExistence) throw new OrganizationNotFoundError();
        throw new Error("Unexpected authorization denial");
      });
      const db = getHarness().db;
      const policy = createTestAdminPolicy(db);
      const hr = actor === "full-outside" ? undefined : await seedHrActor(db, [parent.id]);
      const authorization =
        hr === undefined
          ? undefined
          : {
              ...(await policy.getOrganizationAuthorization(hr)),
              denyMutation,
            };
      const pending = captureRejection(
        service.setOrganization(
          parseOrganization("RACED", "Losing request", OrganizationType.Department, "PARENT"),
          undefined,
          authorization,
        ),
      );
      await Promise.race([prechecked.promise, pending]);
      try {
        // A separate production UoW wins after the first transaction observed no occupied code.
        if (actor === "scoped-inside") {
          await createCommand().service.updateOrganization("OTHER", { orgCode: "RACED" });
        } else {
          await createCommand().service.setOrganization(
            parseOrganization("RACED", "Winner", OrganizationType.Department, "OTHER"),
          );
        }
      } finally {
        release.resolve();
      }
      expect(await pending).toBeInstanceOf(
        actor === "scoped-outside" ? OrganizationNotFoundError : OrganizationCodeExistsError,
      );
      if (actor === "scoped-outside") {
        expect(denyMutation).toHaveBeenCalledWith({
          operationId: "admin.organization.create",
          resourceIdentifier: "RACED",
          reason: "RESOURCE_OUT_OF_SCOPE",
          concealExistence: true,
        });
      } else {
        expect(denyMutation).not.toHaveBeenCalled();
      }
      const after = await facts();
      expect(after.organizations).toHaveLength(actor === "scoped-inside" ? 2 : 3);
      expect(after.organizations.find((row) => row.orgCode === "RACED")).toMatchObject({
        orgName: actor === "scoped-inside" ? "OTHER" : "Winner",
      });
      expect(after.audits).toMatchObject([
        {
          action: actor === "scoped-inside" ? "admin.organization.update" : "admin.organization.create",
        },
      ]);
      expect(after.dirty).toEqual([]);
    });
  }

  test("default and explicit Enable creation build canonical paths and complete closure relations", async () => {
    const { service } = createCommand();
    expect(await service.setOrganization(parseOrganization("ROOT", "Root", OrganizationType.Department))).toMatchObject(
      {
        changed: true,
        result: { status: OrganizationStatus.Enable, level: OrganizationLevel.One, parentCode: null },
      },
    );
    const child = await service.setOrganization(
      OrganizationCreateDtoSchema.parse({
        orgCode: "CHILD",
        orgName: "Child",
        orgType: OrganizationType.Department,
        parentCode: "ROOT",
        status: OrganizationStatus.Enable,
      }),
    );
    const after = await facts();
    const [rootRow, childRow] = after.organizations;
    expect(child).toMatchObject({
      changed: true,
      result: {
        status: OrganizationStatus.Enable,
        parentCode: "ROOT",
        level: OrganizationLevel.Two,
        path: `/${rootRow!.id}/${childRow!.id}`,
      },
    });
    expect(after.closures).toMatchObject([
      { ancestorId: rootRow!.id, descendantId: rootRow!.id, depth: 0 },
      { ancestorId: rootRow!.id, descendantId: childRow!.id, depth: 1 },
      { ancestorId: childRow!.id, descendantId: childRow!.id, depth: 0 },
    ]);
    expect(after.audits).toHaveLength(2);
  });

  test("persists normalized codes and names, permits case-sensitive codes and permits shared long names", async () => {
    const { service } = createCommand();
    const orgName = `Organization-${"N".repeat(80)}`;
    for (const orgCode of ["CASE", "case"]) {
      const result = await service.setOrganization(
        parseOrganization(`  ${orgCode}  `, `  ${orgName}  `, OrganizationType.Department),
      );
      expect(result).toMatchObject({ changed: true, result: { orgCode, orgName } });
    }
    const after = await facts();
    expect(after.organizations).toMatchObject([
      { orgCode: "CASE", orgName },
      { orgCode: "case", orgName },
    ]);
    expect(after.audits).toHaveLength(2);
  });

  test("keeps normalized organization updates as no-ops without new audit or dirty facts", async () => {
    const { service } = createCommand();
    await service.setOrganization(parseOrganization("ORGANIZATION", "Organization", OrganizationType.Department));
    const before = await facts();
    expect(
      await service.updateOrganization(
        "ORGANIZATION",
        OrganizationUpdateDtoSchema.parse({ orgCode: "  ORGANIZATION  ", orgName: "  Organization  " }),
      ),
    ).toEqual({ changed: false, result: null });
    expect(await facts()).toEqual(before);
  });

  for (const status of [OrganizationStatus.Pause, OrganizationStatus.Disable]) {
    test(`non-enabled code ${status} stays occupied for create and rename`, async () => {
      const occupied = await seedOrganization("OCCUPIED");
      await getHarness().db.update(organizations).set({ status }).where(eq(organizations.id, occupied.id));
      await seedOrganization();
      const { service } = createCommand();
      const before = await facts();
      for (const command of [
        () => service.setOrganization(parseOrganization("OCCUPIED", "New", OrganizationType.Department)),
        () => service.updateOrganization("ORGANIZATION", { orgCode: "OCCUPIED" }),
      ]) {
        expect(await captureRejection(command())).toBeInstanceOf(OrganizationCodeExistsError);
      }
      expect(await facts()).toEqual(before);
    });
  }

  test("children and cross-tree Open Responsibility retain their lifecycle blockers", async () => {
    const target = await seedOrganization();
    const child = await seedOrganization("CHILD", target.id);
    const { service } = createCommand();
    expect(await captureRejection(service.deleteOrganization("ORGANIZATION"))).toBeInstanceOf(
      OrganizationHasChildrenError,
    );
    const holder = await seedOrganization("HOLDER");
    await seedOrganizationHolder(holder.id);
    const [employment] = await getHarness().db.select().from(employments);
    const openStatuses = [
      OrganizationResponsibilityAssignmentStatus.Enable,
      OrganizationResponsibilityAssignmentStatus.Pause,
    ];
    for (const status of openStatuses) {
      await getHarness()
        .db.insert(organizationResponsibilityAssignments)
        .values({
          employmentId: employment!.id,
          targetOrganizationId: child.id,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          status,
          startTime: new Date("2026-08-01T00:00:00Z"),
        });
      const before = await facts();
      for (const command of [
        () => service.updateOrganizationStatus("ORGANIZATION", OrganizationStatus.Pause),
        () => service.deleteOrganization("ORGANIZATION"),
      ]) {
        expect(await captureRejection(command())).toBeInstanceOf(OrganizationHasOpenResponsibilityAssignmentError);
      }
      expect(await facts()).toEqual(before);
      await getHarness().db.delete(organizationResponsibilityAssignments);
    }
  });

  for (const firstOperation of ["rename", "delete"] as const) {
    test(`${firstOperation} protects the target from a competing command using its old code`, async () => {
      await seedOrganization();
      const written = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const first = createCommand((tx) => ({
        ...tx,
        organizationRepository: {
          ...tx.organizationRepository,
          updateOrganizationByCode: afterWrite(tx.organizationRepository.updateOrganizationByCode, async () => {
            written.resolve();
            await release.promise;
          }),
          softDeleteOrganizationByCode: afterWrite(tx.organizationRepository.softDeleteOrganizationByCode, async () => {
            written.resolve();
            await release.promise;
          }),
        },
      })).service;
      const firstPending =
        firstOperation === "rename"
          ? first.updateOrganization("ORGANIZATION", { orgCode: "RENAMED" })
          : first.deleteOrganization("ORGANIZATION");
      await Promise.race([written.promise, firstPending]);
      const second = createCommand().service;
      const secondPending = captureRejection(
        firstOperation === "rename"
          ? second.deleteOrganization("ORGANIZATION")
          : second.updateOrganization("ORGANIZATION", { orgName: "Unexpected" }),
      );
      try {
        await waitForPostgresLock(getHarness().sql, "organization");
      } finally {
        release.resolve();
        await Promise.allSettled([firstPending, secondPending]);
      }
      const result = await firstPending;
      const error = await secondPending;
      expect(result).toEqual({ changed: true, result: null });
      expect(error).toBeInstanceOf(OrganizationNotFoundError);
      const after = await facts();
      expect(after.organizations[0]).toMatchObject({
        orgCode: firstOperation === "rename" ? "RENAMED" : "ORGANIZATION",
        orgName: "ORGANIZATION",
        isDelete: firstOperation === "delete",
      });
      expect(after.audits).toHaveLength(1);
      expect(after.dirty).toEqual([]);
    });
  }

  for (const secondOperation of ["status", "profile"] as const) {
    test(`a competing ${secondOperation} command observes committed locked status and preserves other fields`, async () => {
      await seedOrganization();
      const written = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const first = createCommand((tx) => ({
        ...tx,
        organizationRepository: {
          ...tx.organizationRepository,
          updateOrganizationByCode: afterWrite(tx.organizationRepository.updateOrganizationByCode, async () => {
            written.resolve();
            await release.promise;
          }),
        },
      })).service;
      const second = createCommand().service;
      const firstPending = first.updateOrganizationStatus("ORGANIZATION", OrganizationStatus.Pause);
      await Promise.race([written.promise, firstPending]);
      const secondPending =
        secondOperation === "status"
          ? second.updateOrganizationStatus("ORGANIZATION", OrganizationStatus.Pause)
          : second.updateOrganization("ORGANIZATION", { orgName: "New name" });
      try {
        await waitForPostgresLock(getHarness().sql, "organization");
      } finally {
        release.resolve();
        await Promise.allSettled([firstPending, secondPending]);
      }
      const firstResult = await firstPending;
      const secondResult = await secondPending;
      expect(firstResult).toEqual({ changed: true, result: null });
      expect(secondResult).toEqual({ changed: secondOperation === "profile", result: null });
      const after = await facts();
      expect(after.organizations[0]).toMatchObject({
        status: OrganizationStatus.Pause,
        orgName: secondOperation === "profile" ? "New name" : "ORGANIZATION",
      });
      expect(after.audits).toMatchObject([
        { details: { changed: true, status: OrganizationStatus.Pause } },
        { details: { changed: secondOperation === "profile", status: OrganizationStatus.Pause } },
      ]);
      expect(after.dirty).toEqual([]);
    });
  }

  test("creates a DTO and atomically commits an edit, audit and dirty before waking the queue", async () => {
    const { service, enqueueRebuildJobs } = createCommand();
    expect(await service.setOrganization(departmentInput("ORGANIZATION", "ORGANIZATION"))).toMatchObject({
      changed: true,
      result: { orgCode: "ORGANIZATION", orgName: "ORGANIZATION" },
    });
    const initial = await facts();
    expect(initial.audits).toMatchObject([{ action: "admin.organization.create", details: { changed: true } }]);
    const user = await seedOrganizationHolder(initial.organizations[0]!.id);
    let observedAtWakeup: Awaited<ReturnType<typeof facts>> | undefined;
    enqueueRebuildJobs.mockImplementation(async () => {
      observedAtWakeup = await facts();
      return { enqueued: 1, jobIds: ["organization-job"] };
    });
    const result = await service.updateOrganization("ORGANIZATION", { orgName: "Renamed" });
    expect(result).toEqual({ changed: true, result: null });
    expect(enqueueRebuildJobs).toHaveBeenCalledTimes(1);
    expect(observedAtWakeup?.organizations[0]?.orgName).toBe("Renamed");
    expect(observedAtWakeup?.audits).toHaveLength(2);
    expect(observedAtWakeup?.dirty).toMatchObject([{ userId: user.id }]);
  });

  test("profile no-op leaves facts unchanged; status no-op records intent without dirty", async () => {
    const organization = await seedOrganization();
    await seedOrganizationHolder(organization.id);
    const { service, enqueueRebuildJobs } = createCommand();
    const before = await facts();
    expect(
      await service.updateOrganization("ORGANIZATION", {
        orgName: "ORGANIZATION",
        orgType: OrganizationType.Department,
      }),
    ).toEqual({ changed: false, result: null });
    expect(await facts()).toEqual(before);
    const status = await service.updateOrganizationStatus("ORGANIZATION", OrganizationStatus.Enable);
    expect(status).toEqual({ changed: false, result: null });
    const after = await facts();
    expect(after.organizations).toEqual(before.organizations);
    expect(after.audits).toMatchObject([{ action: "admin.organization.status_update", details: { changed: false } }]);
    expect(after.dirty).toEqual([]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
    expect(
      await service.updateOrganization("ORGANIZATION", { status: OrganizationStatus.Enable, orgName: "ORGANIZATION" }),
    ).toEqual({ changed: false, result: null });
    const afterStatusUpdate = await facts();
    expect(afterStatusUpdate.organizations).toEqual(before.organizations);
    expect(afterStatusUpdate.audits).toMatchObject([
      { action: "admin.organization.status_update", details: { changed: false } },
      { action: "admin.organization.update", details: { changed: false } },
    ]);
    expect(afterStatusUpdate.dirty).toEqual([]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
  });

  test("missing targets, repeated deletion and empty updates do not fabricate success", async () => {
    const { service } = createCommand();
    expect(await captureRejection(service.updateOrganization("MISSING", {}))).toBeInstanceOf(BadRequestError);
    for (const command of [
      () => service.updateOrganization("MISSING", { orgName: "Name" }),
      () => service.updateOrganizationStatus("MISSING", OrganizationStatus.Pause),
      () => service.deleteOrganization("MISSING"),
    ]) {
      expect(await captureRejection(command())).toBeInstanceOf(OrganizationNotFoundError);
    }
    await seedOrganization();
    expect(await service.deleteOrganization("ORGANIZATION")).toEqual({ changed: true, result: null });
    const before = await facts();
    expect(await captureRejection(service.deleteOrganization("ORGANIZATION"))).toBeInstanceOf(
      OrganizationNotFoundError,
    );
    const after = await facts();
    expect(after).toEqual(before);
    expect(after.organizations[0]!.isDelete).toBe(true);
    expect(after.audits).toMatchObject([{ action: "admin.organization.delete", details: { changed: true } }]);
  });

  for (const status of [EmploymentStatus.Enable, EmploymentStatus.Pause, EmploymentStatus.Pending]) {
    test(`Open Employment ${status} blocks pause and deletion`, async () => {
      const organization = await seedOrganization();
      await seedOrganizationHolder(organization.id, status);
      const { service } = createCommand();
      const before = await facts();
      for (const command of [
        () => service.updateOrganizationStatus("ORGANIZATION", OrganizationStatus.Pause),
        () => service.deleteOrganization("ORGANIZATION"),
      ]) {
        expect(await captureRejection(command())).toBeInstanceOf(OrganizationHasEmploymentError);
      }
      expect(await facts()).toEqual(before);
    });
  }

  test("profile edits roll back all facts at each failure site", async () => {
    const organization = await seedOrganization();
    await seedOrganizationHolder(organization.id);
    for (const stage of ["audit", "dirty", "search"] as const) {
      const sentinel = new Error(`injected ${stage} failure`);
      const { service, enqueueRebuildJobs } = createCommand((tx) => {
        if (stage === "audit") {
          const recordAuditLog = failAfter(tx.auditService.recordAuditLog, sentinel);
          return { ...tx, auditService: { ...tx.auditService, recordAuditLog } };
        }
        if (stage === "dirty") {
          const recordChanges = failAfter(tx.userDocumentInvalidation.recordChanges, sentinel);
          return { ...tx, userDocumentInvalidation: { recordChanges } };
        }
        const recordChanges = failAfter(tx.organizationDocumentInvalidation.recordChanges, sentinel);
        return { ...tx, organizationDocumentInvalidation: { recordChanges } };
      });
      const before = await facts();
      expect(await captureRejection(service.updateOrganization("ORGANIZATION", { orgName: "Rolled back" }))).toBe(
        sentinel,
      );
      expect(await facts()).toEqual(before);
      expect(enqueueRebuildJobs).not.toHaveBeenCalled();
    }
  });

  test.each(["create", "delete"] as const)(
    "rolls back Admin %s source, closure, audit and search registration together",
    async (operation) => {
      if (operation === "delete") await seedOrganization();
      const sentinel = new Error("injected durable registration failure");
      const { service } = createCommand((tx) => ({
        ...tx,
        organizationDocumentInvalidation: {
          async recordChanges(changes) {
            await tx.organizationDocumentInvalidation.recordChanges(changes);
            throw sentinel;
          },
        },
      }));
      const before = await facts();
      expect(
        await captureRejection(
          operation === "create"
            ? service.setOrganization(parseOrganization("NEW", "New", OrganizationType.Company))
            : service.deleteOrganization("ORGANIZATION"),
        ),
      ).toBe(sentinel);
      expect(await facts()).toEqual(before);
    },
  );

  test("bestEffort queue failure preserves committed success and dirty recovery", async () => {
    const organization = await seedOrganization();
    await seedOrganizationHolder(organization.id);
    const { service, warn } = createCommand(
      (tx) => tx,
      mock(async () => {
        throw new Error("queue unavailable");
      }),
    );
    const result = await service.updateOrganization("ORGANIZATION", { orgName: "Committed" });
    expect(result).toEqual({ changed: true, result: null });
    const after = await facts();
    expect(after.organizations[0]!.orgName).toBe("Committed");
    expect(after.audits).toHaveLength(1);
    expect(after.dirty).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
  });

  for (const method of ["setOrganization", "updateOrganizationByCode", "softDeleteOrganizationByCode"] as const) {
    test(`controlled zero-row ${method} fails closed without audit or dirty`, async () => {
      if (method !== "setOrganization") await seedOrganization();
      const { service } = createCommand((tx) => ({
        ...tx,
        organizationRepository: { ...tx.organizationRepository, [method]: async () => null },
      }));
      const before = await facts();
      const error = await captureRejection(
        method === "setOrganization"
          ? service.setOrganization(departmentInput("NEW", "New"))
          : method === "updateOrganizationByCode"
            ? service.updateOrganization("ORGANIZATION", { orgName: "New" })
            : service.deleteOrganization("ORGANIZATION"),
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(OrganizationCodeExistsError);
      expect(await facts()).toEqual(before);
    });
  }

  test("soft-deleted codes remain occupied for create and rename", async () => {
    await seedOrganization("OCCUPIED");
    await seedOrganization();
    const { service } = createCommand();
    await service.deleteOrganization("OCCUPIED");
    const before = await facts();
    for (const command of [
      () => service.setOrganization(departmentInput("OCCUPIED", "New")),
      () => service.updateOrganization("ORGANIZATION", { orgCode: "OCCUPIED" }),
    ]) {
      expect(await captureRejection(command())).toBeInstanceOf(OrganizationCodeExistsError);
    }
    expect(await facts()).toEqual(before);
  });

  test("extracts real Drizzle cause metadata and preserves unknown unique constraints", async () => {
    await seedOrganization();
    const raw = await captureRejection(
      getHarness().db.insert(organizations).values({
        orgCode: "ORGANIZATION",
        orgName: "Other",
        path: "",
        level: OrganizationLevel.One,
        orgType: OrganizationType.Department,
      }),
    );
    expect(raw).toHaveProperty("cause");
    expect(extractPostgresError(raw)).toEqual({ code: "23505", constraint: "organization_org_code_key" });
    await getHarness().sql`create unique index organization_test_name_unique on organization (org_name)`;
    try {
      const { service } = createCommand();
      const error = await captureRejection(service.setOrganization(departmentInput("OTHER", "ORGANIZATION")));
      expect(error).not.toBeInstanceOf(OrganizationCodeExistsError);
      expect(extractPostgresError(error)).toEqual({ code: "23505", constraint: "organization_test_name_unique" });
      const after = await facts();
      expect(after.organizations).toHaveLength(1);
      expect(after.audits).toEqual([]);
      expect(after.dirty).toEqual([]);
    } finally {
      await getHarness().sql`drop index organization_test_name_unique`;
    }
  });

  for (const operation of ["create", "rename"] as const) {
    test(`${operation} competitors pass prechecks in independent transactions and unique constraint picks one winner`, async () => {
      if (operation === "rename") {
        await seedOrganization("FIRST");
        await seedOrganization("SECOND");
      }
      let arrived = 0;
      const gate = Promise.withResolvers<void>();
      const { service } = createCommand((tx) => ({
        ...tx,
        organizationRepository: {
          ...tx.organizationRepository,
          getAnyOrganizationByCode: async (code) => {
            const current = await tx.organizationRepository.getAnyOrganizationByCode(code);
            if (code === "WINNER") {
              arrived++;
              if (arrived === 2) gate.resolve();
              await gate.promise;
            }
            return current;
          },
        },
      }));
      const results = await Promise.allSettled(
        operation === "create"
          ? ["First", "Second"].map((orgName) =>
              service.setOrganization({
                path: "",
                level: OrganizationLevel.One,
                orgType: OrganizationType.Department,
                orgCode: "WINNER",
                orgName,
                status: OrganizationStatus.Enable,
              }),
            )
          : ["FIRST", "SECOND"].map((code) => service.updateOrganization(code, { orgCode: "WINNER" })),
      );
      expect(arrived).toBe(2);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((result) => result.status === "rejected");
      expect(rejected?.reason).toBeInstanceOf(OrganizationCodeExistsError);
      const after = await facts();
      expect(after.organizations.filter((organization) => organization.orgCode === "WINNER")).toHaveLength(1);
      expect(after.organizations).toHaveLength(operation === "create" ? 1 : 2);
      expect(after.audits).toHaveLength(1);
      expect(after.dirty).toEqual([]);
    });
  }
});

test("an ancestor Delegation does not block deleting an indirectly covered descendant", async () => {
  const root = await seedOrganization("ROOT");
  await seedOrganization("CHILD", root.id);
  await getHarness()
    .db.insert(clientDelegations)
    .values({
      delegatorUserId: 900,
      delegateeUserId: 901,
      clientId: 900,
      organizationScopeId: root.id,
      startTime: new Date("2000-01-01"),
      endTime: new Date("2100-01-01"),
    });
  const result = await createCommand().service.deleteOrganization("CHILD");
  expect(result).toEqual({ changed: true, result: null });
});
