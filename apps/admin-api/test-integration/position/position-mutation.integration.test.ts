import { describe, expect, mock, test } from "bun:test";
import { createAdminApiRepositories } from "@admin-api/composition/repositories";
import type { AdminPositionTransactionPorts } from "@admin-api/services/position/position.service";
import { createPositionService } from "@admin-api/services/position/position.service";
import { EmploymentStatus, OrganizationLevel, OrganizationType, PositionStatus, UserType } from "@iam/contracts";
import { extractPostgresError } from "@iam/db/postgres-error";
import { auditLogs, employments, organizations, positions, userDocumentRebuildStates } from "@iam/db/schema";
import { seedPosition as seedPositionRow, seedUser, useDrizzlePostgresTestHarness } from "@iam/db/testing";
import { PositionCodeExistsError, PositionHasEmploymentError, PositionNotFoundError } from "@iam/domain/position";
import { BadRequestError } from "@iam/runtime/errors";
import { captureRejection } from "@iam/test-support/assertions";
import { mapUnitOfWork } from "@iam/unit-of-work";
import { createDocumentCommandUnitOfWork, failAfter } from "../support/admin-harness";
import { waitForPostgresLock } from "../support/postgres-lock";

const getHarness = useDrizzlePostgresTestHarness();

function createCommand(
  decorate: (tx: AdminPositionTransactionPorts) => AdminPositionTransactionPorts = (tx) => tx,
  enqueueRebuildJobs = mock(async () => ({ enqueued: 1, jobIds: ["position-job"] })),
) {
  const warn = mock(() => undefined);
  const uow = createDocumentCommandUnitOfWork({
    sourceDb: getHarness().db,
    clock: { nowDate: () => new Date("2026-09-07T00:00:00Z") },
    enqueueRebuildJobs,
    warn,
  });
  return {
    enqueueRebuildJobs,
    warn,
    service: createPositionService({
      positionRepository: createAdminApiRepositories(getHarness().db).position,
      customAttributeDefinitions: createAdminApiRepositories(getHarness().db).customAttribute,
      uow: mapUnitOfWork(uow, (tx) =>
        decorate({
          positionRepository: tx.repositories.position,
          customAttributeDefinitions: tx.repositories.customAttribute,
          auditService: tx.auditService,
          userDocumentInvalidation: tx.userDocumentInvalidation,
        }),
      ),
    }),
  };
}

async function seedPosition(posCode = "POSITION") {
  const position = await seedPositionRow(getHarness().db, {
    posCode,
    posName: posCode,
    status: PositionStatus.Enable,
  });
  return position;
}

async function seedEmployment(positionId: number, status = EmploymentStatus.Enable) {
  const user = await seedUser(getHarness().db, { username: "holder", name: "Holder", userType: UserType.Formal });
  const [organization] = await getHarness()
    .db.insert(organizations)
    .values({
      orgCode: "ORG",
      orgName: "Organization",
      path: "/1",
      level: OrganizationLevel.One,
      orgType: OrganizationType.Department,
    })
    .returning();
  await getHarness().db.insert(employments).values({
    userId: user.id,
    orgId: organization!.id,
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
    dirty: await getHarness().db.select().from(userDocumentRebuildStates),
  };
}

describe("Position mutations through production PostgreSQL UnitOfWork", () => {
  test("normalizes position identifiers and names before lookup and persistence", async () => {
    const { service } = createCommand();

    const created = await service.setPosition({
      posCode: "  MiXeD-Code  ",
      posName: "  Platform Engineer  ",
      status: PositionStatus.Enable,
    });
    const differentlyCased = await service.setPosition({
      posCode: "mixed-code",
      posName: "Platform Engineer",
      status: PositionStatus.Enable,
    });

    expect(created).toMatchObject({
      changed: true,
      result: {
        posCode: "MiXeD-Code",
        posName: "Platform Engineer",
      },
    });
    expect(differentlyCased).toMatchObject({
      changed: true,
      result: {
        posCode: "mixed-code",
        posName: "Platform Engineer",
      },
    });
    const after = await facts();
    expect(after.positions).toMatchObject([
      {
        posCode: "MiXeD-Code",
        posName: "Platform Engineer",
      },
      {
        posCode: "mixed-code",
        posName: "Platform Engineer",
      },
    ]);
  });

  test("treats a normalized equivalent partial update as no business change", async () => {
    await seedPosition();
    const { service } = createCommand();
    const before = await facts();

    const result = await service.updatePosition("POSITION", {
      posCode: "  POSITION  ",
      posName: "  POSITION  ",
    });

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
      expect(after.dirty).toEqual([]);
    });
  }

  test("creates a DTO and atomically commits an edit, audit and dirty before waking the queue", async () => {
    const { service, enqueueRebuildJobs } = createCommand();
    const created = await service.setPosition({
      posCode: "POSITION",
      posName: "POSITION",
      status: PositionStatus.Enable,
    });
    expect(created).toMatchObject({ changed: true, result: { posCode: "POSITION", posName: "POSITION" } });
    const initial = await facts();
    expect(initial.audits).toMatchObject([{ action: "admin.position.create", details: { changed: true } }]);
    const user = await seedEmployment(initial.positions[0]!.id);
    let observedAtWakeup: Awaited<ReturnType<typeof facts>> | undefined;
    enqueueRebuildJobs.mockImplementation(async () => {
      observedAtWakeup = await facts();
      return { enqueued: 1, jobIds: ["position-job"] };
    });
    const result = await service.updatePosition("POSITION", { posName: "Renamed" });
    expect(result).toEqual({ changed: true, result: null });
    expect(enqueueRebuildJobs).toHaveBeenCalledTimes(1);
    expect(observedAtWakeup?.positions[0]?.posName).toBe("Renamed");
    expect(observedAtWakeup?.audits).toHaveLength(2);
    expect(observedAtWakeup?.dirty).toMatchObject([{ userId: user.id }]);
  });

  test("profile no-op leaves facts unchanged; status no-op records intent without dirty", async () => {
    const position = await seedPosition();
    await seedEmployment(position.id);
    const { service, enqueueRebuildJobs } = createCommand();
    const before = await facts();
    const edit = await service.updatePosition("POSITION", { posName: "POSITION", description: null });
    expect(edit).toEqual({ changed: false, result: null });
    const afterEdit = await facts();
    expect(afterEdit).toEqual(before);
    const status = await service.updatePositionStatus("POSITION", PositionStatus.Enable);
    expect(status).toEqual({ changed: false, result: null });
    const after = await facts();
    expect(after.positions).toEqual(before.positions);
    expect(after.audits).toMatchObject([{ action: "admin.position.status_update", details: { changed: false } }]);
    expect(after.dirty).toEqual([]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
    const updateStatus = await service.updatePosition("POSITION", {
      status: PositionStatus.Enable,
      posName: "POSITION",
    });
    expect(updateStatus).toEqual({ changed: false, result: null });
    const afterStatusUpdate = await facts();
    expect(afterStatusUpdate.positions).toEqual(before.positions);
    expect(afterStatusUpdate.audits).toMatchObject([
      { action: "admin.position.status_update", details: { changed: false } },
      { action: "admin.position.update", details: { changed: false } },
    ]);
    expect(afterStatusUpdate.dirty).toEqual([]);
    expect(enqueueRebuildJobs).not.toHaveBeenCalled();
  });

  test("missing targets, repeated deletion and empty updates do not fabricate success", async () => {
    const { service } = createCommand();
    const empty = await captureRejection(service.updatePosition("MISSING", {}));
    expect(empty).toBeInstanceOf(BadRequestError);
    for (const command of [
      () => service.updatePosition("MISSING", { posName: "Name" }),
      () => service.updatePositionStatus("MISSING", PositionStatus.Pause),
      () => service.deletePosition("MISSING"),
    ]) {
      const error = await captureRejection(command());
      expect(error).toBeInstanceOf(PositionNotFoundError);
    }
    await seedPosition();
    const deleted = await service.deletePosition("POSITION");
    expect(deleted).toEqual({ changed: true, result: null });
    const before = await facts();
    const repeated = await captureRejection(service.deletePosition("POSITION"));
    expect(repeated).toBeInstanceOf(PositionNotFoundError);
    const after = await facts();
    expect(after).toEqual(before);
    expect(after.positions[0]!.isDelete).toBe(true);
    expect(after.audits).toMatchObject([{ action: "admin.position.delete", details: { changed: true } }]);
  });

  for (const status of [EmploymentStatus.Enable, EmploymentStatus.Pause, EmploymentStatus.Pending]) {
    test(`Open Employment ${status} blocks pause and deletion`, async () => {
      const position = await seedPosition();
      await seedPosition("OCCUPIED");
      await seedEmployment(position.id, status);
      const { service } = createCommand();
      const before = await facts();
      for (const command of [
        () => service.updatePositionStatus("POSITION", PositionStatus.Pause),
        () => service.deletePosition("POSITION"),
        () => service.updatePosition("POSITION", { posCode: "OCCUPIED", status: PositionStatus.Pause }),
      ]) {
        const error = await captureRejection(command());
        expect(error).toBeInstanceOf(PositionHasEmploymentError);
      }
      const after = await facts();
      expect(after).toEqual(before);
    });
  }

  test("profile edits roll back all facts at each failure site", async () => {
    const position = await seedPosition();
    await seedEmployment(position.id);
    for (const stage of ["audit", "dirty"] as const) {
      const sentinel = new Error(`injected ${stage} failure`);
      const { service, enqueueRebuildJobs } = createCommand((tx) => ({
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
      const error = await captureRejection(service.updatePosition("POSITION", { posName: "Rolled back" }));
      expect(error).toBe(sentinel);
      const after = await facts();
      expect(after).toEqual(before);
      expect(enqueueRebuildJobs).not.toHaveBeenCalled();
    }
  });

  test("bestEffort queue failure preserves committed success and dirty recovery", async () => {
    const position = await seedPosition();
    await seedEmployment(position.id);
    const { service, warn } = createCommand(
      (tx) => tx,
      mock(async () => {
        throw new Error("queue unavailable");
      }),
    );
    const result = await service.updatePosition("POSITION", { description: "Committed" });
    expect(result).toEqual({ changed: true, result: null });
    const after = await facts();
    expect(after.positions[0]!.description).toBe("Committed");
    expect(after.audits).toHaveLength(1);
    expect(after.dirty).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
  });

  test("soft-deleted codes remain occupied for create and rename", async () => {
    await seedPosition("OCCUPIED");
    await seedPosition();
    const { service } = createCommand();
    await service.deletePosition("OCCUPIED");
    const before = await facts();
    for (const [command, message] of [
      [
        () => service.setPosition({ posCode: "  OCCUPIED  ", posName: "New", status: PositionStatus.Enable }),
        "重复岗位code代码",
      ],
      [() => service.updatePosition("POSITION", { posCode: "  OCCUPIED  " }), "重命名岗位编码失败：岗位编码已存在"],
    ] as const) {
      const error = await captureRejection(command());
      expect(error).toBeInstanceOf(PositionCodeExistsError);
      expect(error).toMatchObject({ httpStatus: 409, message });
    }
    const after = await facts();
    expect(after).toEqual(before);
  });

  test("extracts real Drizzle cause metadata and preserves unknown unique constraints", async () => {
    await seedPosition();
    const raw = await captureRejection(
      getHarness().db.insert(positions).values({ posCode: "POSITION", posName: "Other" }),
    );
    expect(raw).toHaveProperty("cause");
    expect(extractPostgresError(raw)).toEqual({ code: "23505", constraint: "position_post_code_key" });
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
      expect(after.dirty).toEqual([]);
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
      expect(rejected?.reason).toMatchObject({ httpStatus: 409 });
      const after = await facts();
      expect(after.positions.filter((position) => position.posCode === "WINNER")).toHaveLength(1);
      expect(after.positions).toHaveLength(operation === "create" ? 1 : 2);
      expect(after.audits).toHaveLength(1);
      expect(after.dirty).toEqual([]);
    });
  }
});
