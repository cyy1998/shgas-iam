import { describe, expect, test } from "bun:test";
import {
  bindPositionParticipants,
  createPositionCommands,
  PositionCodeExistsError,
  PositionHasEmploymentError,
  PositionNotFoundError,
} from "@backend/directory/position/admin";
import { documentQueues } from "@backend/documents/jobs";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { auditLogs, employments, POSITION_CODE_UNIQUE_INDEX, positions } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedEmployment,
  seedOrganization,
  seedPosition as seedPositionRow,
  seedUser,
} from "@backend/platform/db/testing/seed";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { EmploymentStatus, PositionStatus, UserType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { drainDocuments } from "../../support/document-queue";
import { createTestSourceCommandDependencies, failAfter } from "../support/admin-harness";
import { waitForPostgresLock } from "../support/postgres-lock";
import { rejectDocumentJobs, useDocumentQueue } from "../support/user-document-workflow";

type PositionParticipants = ReturnType<typeof bindPositionParticipants>;

const getHarness = useDrizzlePostgresTestHarness();
const getBoss = useDocumentQueue(getHarness);

function createCommand(decorate: (tx: PositionParticipants) => PositionParticipants = (tx) => tx) {
  const uow = createTestSourceCommandDependencies({
    boss: getBoss(),
    sourceDb: getHarness().db,
    clock: { nowDate: () => new Date("2026-09-07T00:00:00Z") },
  });
  return {
    service: createPositionCommands(uow, (tx, source) => decorate(bindPositionParticipants(tx, source))),
  };
}

function enabledPosition(posCode: string, posName = posCode) {
  return { posCode, posName, status: PositionStatus.Enable };
}

function seedPosition(posCode = "POSITION") {
  return seedPositionRow(getHarness().db, enabledPosition(posCode));
}

async function seedPositionHolder(positionId: number, status = EmploymentStatus.Enable) {
  const user = await seedUser(getHarness().db, { username: "holder", name: "Holder", userType: UserType.Formal });
  const organization = await seedOrganization(getHarness().db, { orgCode: "ORG", orgName: "Organization" });
  await seedEmployment(getHarness().db, {
    userId: user.id,
    orgId: organization.id,
    posId: positionId,
    status,
    startTime: "2026-08-01",
  });
  return user;
}

async function facts() {
  return {
    positions: await getHarness().db.select().from(positions).orderBy(positions.id),
    audits: await getHarness().db.select().from(auditLogs).orderBy(auditLogs.id),
    userChanges: await getBoss().findJobs(documentQueues.user.expand, { queued: true }),
  };
}

describe("Position mutations through production PostgreSQL UnitOfWork", () => {
  test("normalizes position identifiers and names before lookup and persistence", async () => {
    const { service } = createCommand();

    const created = await service.setPosition(enabledPosition("  MiXeD-Code  ", "  Platform Engineer  "));
    const differentlyCased = await service.setPosition(enabledPosition("mixed-code", "Platform Engineer"));

    expect(created).toMatchObject({ changed: true, result: { posCode: "MiXeD-Code", posName: "Platform Engineer" } });
    expect(differentlyCased).toMatchObject({
      changed: true,
      result: { posCode: "mixed-code", posName: "Platform Engineer" },
    });
    const after = await facts();
    expect(after.positions).toMatchObject([
      { posCode: "MiXeD-Code", posName: "Platform Engineer" },
      { posCode: "mixed-code", posName: "Platform Engineer" },
    ]);
  });

  test("treats a normalized equivalent partial update as no business change", async () => {
    await seedPosition();
    const { service } = createCommand();
    const before = await facts();

    const result = await service.updatePosition("POSITION", { posCode: "  POSITION  ", posName: "  POSITION  " });

    expect(result).toEqual({ changed: false, result: null });
    expect(await facts()).toEqual(before);
  });

  for (const secondOperation of ["status", "profile"] as const) {
    test(`a competing ${secondOperation} command observes committed locked status and preserves other fields`, async () => {
      await seedPosition();
      const written = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const first = createCommand((tx) => ({
        ...tx,
        positionRepository: {
          ...tx.positionRepository,
          updatePositionByCode: async (code, patch) => {
            const result = await tx.positionRepository.updatePositionByCode(code, patch);
            written.resolve();
            await release.promise;
            return result;
          },
        },
      })).service;
      const second = createCommand().service;
      const firstPending = first.updatePositionStatus("POSITION", PositionStatus.Pause);
      await Promise.race([written.promise, firstPending]);
      const secondPending =
        secondOperation === "status"
          ? second.updatePositionStatus("POSITION", PositionStatus.Pause)
          : second.updatePosition("POSITION", { posName: "New name" });
      try {
        await waitForPostgresLock(getHarness().sql, "position");
      } finally {
        release.resolve();
        await Promise.allSettled([firstPending, secondPending]);
      }
      const firstResult = await firstPending;
      const secondResult = await secondPending;
      expect(firstResult).toEqual({ changed: true, result: null });
      expect(secondResult).toEqual({ changed: secondOperation === "profile", result: null });
      const after = await facts();
      expect(after.positions[0]).toMatchObject({
        status: PositionStatus.Pause,
        posName: secondOperation === "profile" ? "New name" : "POSITION",
      });
      expect(after.audits).toMatchObject([
        { details: { changed: true, status: PositionStatus.Pause } },
        { details: { changed: secondOperation === "profile", status: PositionStatus.Pause } },
      ]);
      expect((await drainDocuments(getHarness().db, "user")).user).toEqual([]);
    });
  }

  test("creates a DTO and commits the edit, audit and publication work together", async () => {
    const { service } = createCommand();
    expect(await service.setPosition(enabledPosition("POSITION"))).toMatchObject({
      changed: true,
      result: { posCode: "POSITION", posName: "POSITION" },
    });
    const initial = await facts();
    expect(initial.audits).toMatchObject([{ action: "admin.position.create", details: { changed: true } }]);
    const user = await seedPositionHolder(initial.positions[0]!.id);
    const result = await service.updatePosition("POSITION", { posName: "Renamed" });
    expect(result).toEqual({ changed: true, result: null });
    const observed = await facts();
    expect(observed.positions[0]?.posName).toBe("Renamed");
    expect(observed.audits).toHaveLength(2);
    expect((await drainDocuments(getHarness().db, "user")).user).toEqual([user.id]);
  });

  test("profile no-op leaves facts unchanged; status no-op records intent without dirty", async () => {
    const position = await seedPosition();
    await seedPositionHolder(position.id);
    const { service } = createCommand();
    const before = await facts();
    expect(await service.updatePosition("POSITION", { posName: "POSITION", description: null })).toEqual({
      changed: false,
      result: null,
    });
    expect(await facts()).toEqual(before);
    const status = await service.updatePositionStatus("POSITION", PositionStatus.Enable);
    expect(status).toEqual({ changed: false, result: null });
    const after = await facts();
    expect(after.positions).toEqual(before.positions);
    expect(after.audits).toMatchObject([{ action: "admin.position.status_update", details: { changed: false } }]);
    expect(after.userChanges).toEqual([]);
    expect(await service.updatePosition("POSITION", { status: PositionStatus.Enable, posName: "POSITION" })).toEqual({
      changed: false,
      result: null,
    });
    const afterStatusUpdate = await facts();
    expect(afterStatusUpdate.positions).toEqual(before.positions);
    expect(afterStatusUpdate.audits).toMatchObject([
      { action: "admin.position.status_update", details: { changed: false } },
      { action: "admin.position.update", details: { changed: false } },
    ]);
    expect(afterStatusUpdate.userChanges).toEqual([]);
  });

  test("missing targets, repeated deletion and empty updates do not fabricate success", async () => {
    const { service } = createCommand();
    expect(await captureRejection(service.updatePosition("MISSING", {}))).toBeInstanceOf(BadRequestError);
    for (const command of [
      () => service.updatePosition("MISSING", { posName: "Name" }),
      () => service.updatePositionStatus("MISSING", PositionStatus.Pause),
      () => service.deletePosition("MISSING"),
    ]) {
      expect(await captureRejection(command())).toBeInstanceOf(PositionNotFoundError);
    }
    await seedPosition();
    expect(await service.deletePosition("POSITION")).toEqual({ changed: true, result: null });
    const before = await facts();
    expect(await captureRejection(service.deletePosition("POSITION"))).toBeInstanceOf(PositionNotFoundError);
    const after = await facts();
    expect(after).toEqual(before);
    expect(after.positions[0]!.isDelete).toBe(true);
    expect(after.audits).toMatchObject([{ action: "admin.position.delete", details: { changed: true } }]);
  });

  for (const status of [EmploymentStatus.Enable, EmploymentStatus.Pause, EmploymentStatus.Pending]) {
    test(`Open Employment ${status} blocks pause and deletion`, async () => {
      const position = await seedPosition();
      await seedPosition("OCCUPIED");
      await seedPositionHolder(position.id, status);
      const { service } = createCommand();
      const before = await facts();
      for (const command of [
        () => service.updatePositionStatus("POSITION", PositionStatus.Pause),
        () => service.deletePosition("POSITION"),
        () => service.updatePosition("POSITION", { posCode: "OCCUPIED", status: PositionStatus.Pause }),
      ]) {
        expect(await captureRejection(command())).toBeInstanceOf(PositionHasEmploymentError);
      }
      expect(await facts()).toEqual(before);
    });
  }

  test("profile edits roll back all facts at each failure site", async () => {
    const position = await seedPosition();
    await seedPositionHolder(position.id);
    for (const stage of ["audit", "dirty"] as const) {
      const sentinel = new Error(`injected ${stage} failure`);
      const { service } = createCommand((tx) => ({
        ...tx,
        ...(stage === "audit"
          ? {
              auditService: {
                ...tx.auditService,
                recordAuditLog: failAfter(tx.auditService.recordAuditLog, sentinel),
              },
            }
          : {
              userDocumentInvalidation: {
                recordChanges: failAfter(tx.userDocumentInvalidation.recordChanges, sentinel),
              },
            }),
      }));
      const before = await facts();
      expect(await captureRejection(service.updatePosition("POSITION", { posName: "Rolled back" }))).toBe(sentinel);
      expect(await facts()).toEqual(before);
    }
  });

  test("rolls back a Position edit and audit when enqueue fails", async () => {
    const position = await seedPosition();
    await seedPositionHolder(position.id);
    const before = await facts();
    await rejectDocumentJobs(getHarness().db, () =>
      createCommand().service.updatePosition("POSITION", { description: "Rejected" }),
    );
    expect(await facts()).toEqual(before);
  });

  test("reuses deleted position codes for creation and rename without moving employment history", async () => {
    const original = await seedPosition("REUSED");
    await seedPositionHolder(original.id, EmploymentStatus.Disable);
    const { service } = createCommand();
    await service.deletePosition("REUSED");
    const first = await service.setPosition(enabledPosition("  REUSED  ", "First"));
    await service.deletePosition("REUSED");
    const second = await service.setPosition(enabledPosition("REUSED", "Second"));
    await service.updatePosition("REUSED", { posCode: "OTHER" });
    await service.updatePosition("OTHER", { posCode: "  REUSED  ", posName: "Current" });

    expect((await facts()).positions).toMatchObject([
      { id: original.id, posCode: "REUSED", posName: "REUSED", isDelete: true },
      { id: first.result.id, posCode: "REUSED", posName: "First", isDelete: true },
      { id: second.result.id, posCode: "REUSED", posName: "Current", isDelete: false },
    ]);
    expect(await getHarness().db.select().from(employments)).toMatchObject([{ posId: original.id }]);
  });

  test.each([PositionStatus.Pause, PositionStatus.Disable])(
    "position status %i still blocks create and rename",
    async (status) => {
      await seedPositionRow(getHarness().db, { posCode: "OCCUPIED", status });
      await seedPosition();
      const { service } = createCommand();
      const before = await facts();
      for (const command of [
        () => service.setPosition(enabledPosition("  OCCUPIED  ", "New")),
        () => service.updatePosition("POSITION", { posCode: "  OCCUPIED  " }),
      ]) {
        const error = await captureRejection(command());
        expect(error).toBeInstanceOf(PositionCodeExistsError);
        expect(error).toMatchObject({ code: "POSITION.CODE_EXISTS", httpStatus: 409, message: "编码已存在" });
      }
      expect(await facts()).toEqual(before);
    },
  );

  test("extracts real Drizzle cause metadata and preserves unknown unique constraints", async () => {
    await seedPosition();
    const raw = await captureRejection(
      getHarness().db.insert(positions).values({ posCode: "POSITION", posName: "Other" }),
    );
    expect(raw).toHaveProperty("cause");
    expect(extractPostgresError(raw)).toEqual({ code: "23505", constraint: POSITION_CODE_UNIQUE_INDEX });
    await getHarness().sql`create unique index position_test_name_unique on position (post_name)`;
    try {
      const { service } = createCommand();
      const error = await captureRejection(
        service.setPosition({ posCode: "OTHER", posName: "POSITION", status: PositionStatus.Enable }),
      );
      expect(error).not.toBeInstanceOf(PositionCodeExistsError);
      expect(extractPostgresError(error)).toEqual({ code: "23505", constraint: "position_test_name_unique" });
      const after = await facts();
      expect(after.positions).toHaveLength(1);
      expect(after.audits).toEqual([]);
      expect((await drainDocuments(getHarness().db, "user")).user).toEqual([]);
    } finally {
      await getHarness().sql`drop index position_test_name_unique`;
    }
  });

  for (const operation of ["create", "rename"] as const) {
    test(`${operation} competitors reach independent writes and unique constraint picks one winner`, async () => {
      if (operation === "rename") {
        await seedPosition("FIRST");
        await seedPosition("SECOND");
      }
      let arrived = 0;
      const gate = Promise.withResolvers<void>();
      async function waitForBothWrites() {
        if (++arrived === 2) gate.resolve();
        await gate.promise;
      }
      const { service } = createCommand((tx) => ({
        ...tx,
        positionRepository: {
          ...tx.positionRepository,
          setPosition: async (input) => {
            await waitForBothWrites();
            return await tx.positionRepository.setPosition(input);
          },
          updatePositionByCode: async (code, patch) => {
            await waitForBothWrites();
            return await tx.positionRepository.updatePositionByCode(code, patch);
          },
        },
      }));
      const results = await Promise.allSettled(
        operation === "create"
          ? ["First", "Second"].map((posName) =>
              service.setPosition({ posCode: "WINNER", posName, status: PositionStatus.Enable }),
            )
          : ["FIRST", "SECOND"].map((code) => service.updatePosition(code, { posCode: "WINNER" })),
      );
      expect(arrived).toBe(2);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((result) => result.status === "rejected");
      expect(rejected?.reason).toBeInstanceOf(PositionCodeExistsError);
      expect(rejected?.reason).toMatchObject({ code: "POSITION.CODE_EXISTS", httpStatus: 409, message: "编码已存在" });
      const after = await facts();
      expect(after.positions.filter((position) => position.posCode === "WINNER")).toHaveLength(1);
      expect(after.positions).toHaveLength(operation === "create" ? 1 : 2);
      expect(after.audits).toHaveLength(1);
      expect((await drainDocuments(getHarness().db, "user")).user).toEqual([]);
    });
  }
});
