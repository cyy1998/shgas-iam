import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { SubjectAccessMutationReceipt } from "@backend/identity/subject-access";
import type { DbClient } from "@backend/platform/db";
import { employments, positions, users } from "@backend/platform/db/schema/public";
import type { DrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedOrganization, seedPosition, seedUser } from "@backend/platform/db/testing/seed";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import { createUserHandlers } from "@backend/surfaces/integration/routes/internal/user/user.handlers";
import { createUserRoute } from "@backend/surfaces/integration/routes/internal/user/user.index";
import { createEmploymentRepository } from "@backend/surfaces/integration/services/employment/employment.repository";
import { createOrganizationRepository } from "@backend/surfaces/integration/services/organization/organization.repository";
import { createPositionRepository } from "@backend/surfaces/integration/services/position/position.repository";
import { createUserRepository } from "@backend/surfaces/integration/services/user/user.repository";
import type { RegisterPurveyorContactTransactionPorts } from "@backend/surfaces/integration/use-cases/internal/register-purveyor-contact/register-purveyor-contact.port";
import { createRegisterPurveyorContactUseCase } from "@backend/surfaces/integration/use-cases/internal/register-purveyor-contact/register-purveyor-contact.use-case";
import { EmploymentStatus, PositionStatus, UserStatus, UserType } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";

const mobile = "13800000000";
const subjectAccessMutationReceipts = [
  {
    subjectIdentifier: "20000000-0000-4000-8000-000000000001",
    transitionId: "30000000-0000-4000-8000-000000000001",
    ownerToken: "40000000-0000-4000-8000-000000000001",
  },
  {
    subjectIdentifier: "20000000-0000-4000-8000-000000000002",
    transitionId: "30000000-0000-4000-8000-000000000002",
    ownerToken: "40000000-0000-4000-8000-000000000002",
  },
] satisfies readonly SubjectAccessMutationReceipt[];

let harness: DrizzlePostgresTestHarness;

const contactOptions = {
  actor: {
    actorType: "client" as const,
    actorUserId: null,
    actorUsername: null,
    actorClientCode: "portal",
    actorSystemKey: null,
  },
};

beforeAll(async () => {
  harness = await createDrizzlePostgresTestHarness();
});

beforeEach(async () => {
  await harness.reset();
  await seedOrganization(harness.db, { id: 2, orgCode: "SUP", orgName: "Supplier" });
  await seedPosition(harness.db, { id: 3, posCode: "P001", posName: "Supplier Contact" });
});

afterAll(async () => {
  await harness?.close();
});

describe("Register Purveyor Contact PostgreSQL contract", () => {
  test("serializes same-mobile registrations to one user and one audit target", async () => {
    const { auditEvents, useCase } = createUseCase({ delayLockedMobileMiss: true });
    const options = {
      actor: {
        actorType: "client" as const,
        actorUserId: null,
        actorUsername: null,
        actorClientCode: "portal",
        actorSystemKey: null,
      },
    };

    const results = await Promise.all([
      useCase.execute(
        {
          mobile,
          name: "张三",
          orgCode: "SUP",
          username: "supplier-a",
        },
        options,
      ),
      useCase.execute(
        {
          mobile: " 13800000000 ",
          name: "李四",
          orgCode: "SUP",
          username: "supplier-b",
        },
        options,
      ),
    ]);
    expect(results).toEqual([true, true]);

    const persistedUsers = await harness.db.select({ id: users.id }).from(users).where(eq(users.mobile, mobile));
    const persistedEmployments = await harness.db.select({ userId: employments.userId }).from(employments);
    expect(persistedUsers).toHaveLength(1);
    expect(persistedEmployments).toEqual([{ userId: persistedUsers[0]!.id }]);
    expect(auditEvents).toHaveLength(2);
    expect(new Set(auditEvents.map((event) => event.targetId ?? null))).toEqual(new Set([persistedUsers[0]!.id]));
    expect(auditEvents.map((event) => event.details?.existingContact).sort()).toEqual([false, true]);
  });

  test.each([EmploymentStatus.Pending, EmploymentStatus.Pause])(
    "a matching open Employment in state %s remains unchanged on repeated registration",
    async (status) => {
      const { useCase } = createUseCase();
      const app = createContactApp(useCase);
      const input = { mobile, name: "Contact", orgCode: "SUP", username: "supplier" };
      const created = await requestContact(app, input);
      expect(created.status).toBe(200);
      await harness.db.update(employments).set({ status, startTime: "2090-01-01" });
      const before = await harness.db.select().from(employments);
      const repeated = await requestContact(app, input);
      expect(repeated.status).toBe(200);
      const after = await harness.db.select().from(employments);
      expect(after).toEqual(before);
    },
  );

  test.each([false, true])("rejects a disabled contact Position for an existing User: %s", async (existing) => {
    if (existing) await seedUser(harness.db, { username: "existing", name: "Existing", mobile });
    await harness.db.update(positions).set({ status: PositionStatus.Disable }).where(eq(positions.posCode, "P001"));
    const { useCase, auditEvents } = createUseCase({ readExistingContact: existing });
    const response = await requestContact(createContactApp(useCase), {
      mobile,
      name: "Contact",
      orgCode: "SUP",
      username: "supplier",
    });

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body).toMatchObject({ message: "系统基本信息缺失" });
    const persistedUsers = await harness.db.select().from(users);
    const persistedEmployments = await harness.db.select().from(employments);
    expect(persistedUsers).toHaveLength(existing ? 1 : 0);
    expect(persistedEmployments).toEqual([]);
    expect(auditEvents).toEqual([]);
  });

  test("normalizes a new contact through the real HTTP parser and preserves username case", async () => {
    const { useCase } = createUseCase();
    const app = createContactApp(useCase);
    const response = await requestContact(app, {
      mobile: "  12345678 \t",
      name: "  Contact Name  ",
      orgCode: "SUP",
      username: "  Mixed-Case  ",
    });
    expect(response.status).toBe(200);

    const persisted = await harness.db.select().from(users);
    expect(persisted).toMatchObject([
      {
        mobile: "12345678",
        name: "Contact Name",
        username: "Mixed-Case",
        userType: UserType.External,
      },
    ]);
    const employmentsForContact = await harness.db.select().from(employments);
    expect(employmentsForContact).toMatchObject([
      { userId: persisted[0]!.id, status: EmploymentStatus.Enable, startTime: null, endTime: null },
    ]);
  });

  test.each([
    ["blank username", { mobile: "13800000001", name: "Valid", orgCode: "SUP", username: "   " }],
    ["overlong username", { mobile: "13800000002", name: "Valid", orgCode: "SUP", username: "U".repeat(65) }],
    ["blank name", { mobile: "13800000003", name: "   ", orgCode: "SUP", username: "valid" }],
    ["overlong name", { mobile: "13800000004", name: "N".repeat(65), orgCode: "SUP", username: "valid" }],
  ] as const)("rejects a normalized %s without creating User or Employment facts", async (_, input) => {
    const { useCase } = createUseCase();
    const app = createContactApp(useCase);
    const response = await requestContact(app, input);
    expect(response.status).toBe(422);
    const persistedUsers = await harness.db.select().from(users);
    const persistedEmployments = await harness.db.select().from(employments);
    expect(persistedUsers).toEqual([]);
    expect(persistedEmployments).toEqual([]);
  });

  test("accepts 64-character username and name fields", async () => {
    const { useCase } = createUseCase();
    const app = createContactApp(useCase);
    const username = "u".repeat(64);
    const name = "N".repeat(64);
    const response = await requestContact(app, {
      mobile: "13800000011",
      name,
      orgCode: "SUP",
      username,
    });
    expect(response.status).toBe(200);

    const persisted = await harness.db.select({ name: users.name, username: users.username }).from(users);
    expect(persisted).toEqual([{ name, username }]);
  });

  test("preserves username case in uniqueness decisions", async () => {
    const { useCase } = createUseCase();
    const app = createContactApp(useCase);
    for (const [username, currentMobile] of [
      ["case-user", "13800000011"],
      ["Case-User", "13800000012"],
    ]) {
      const response = await requestContact(app, {
        mobile: currentMobile,
        name: username,
        orgCode: "SUP",
        username,
      });
      expect(response.status).toBe(200);
    }

    const persisted = await harness.db.select({ name: users.name, username: users.username }).from(users);
    expect(persisted).toEqual([
      { name: "case-user", username: "case-user" },
      { name: "Case-User", username: "Case-User" },
    ]);
  });

  test("allows distinct usernames to share a contact name", async () => {
    const { useCase } = createUseCase();
    const app = createContactApp(useCase);
    for (const [username, currentMobile] of [
      ["first-user", "13800000011"],
      ["second-user", "13800000012"],
    ]) {
      const response = await requestContact(app, {
        mobile: currentMobile,
        name: "Same Name",
        orgCode: "SUP",
        username,
      });
      expect(response.status).toBe(200);
    }

    const persisted = await harness.db.select({ name: users.name, username: users.username }).from(users);
    expect(persisted).toEqual([
      { name: "Same Name", username: "first-user" },
      { name: "Same Name", username: "second-user" },
    ]);
  });

  for (const occupiedBy of ["active", "soft-deleted"] as const) {
    test(`maps a ${occupiedBy} username conflict and leaves no new contact facts`, async () => {
      await seedUser(harness.db, {
        username: "occupied",
        name: "Existing",
        isDelete: occupiedBy === "soft-deleted",
      });
      const { useCase } = createUseCase();
      const response = await requestContact(createContactApp(useCase), {
        mobile: "13800000005",
        name: "New Contact",
        orgCode: "SUP",
        username: "  occupied  ",
      });
      expect(response.status).toBe(409);
      const body = await response.json();
      const persistedUsers = await harness.db.select().from(users);
      const persistedEmployments = await harness.db.select().from(employments);
      expect(body).toMatchObject({ code: DirectoryErrorCode.UsernameAlreadyExists });
      expect(persistedUsers).toHaveLength(1);
      expect(persistedEmployments).toEqual([]);
    });
  }

  test("a disabled contact retains the number and is not assigned a new Employment", async () => {
    await seedUser(harness.db, { username: "owner", name: "Owner", mobile, status: UserStatus.Disable });
    const { useCase, auditEvents } = createUseCase({ readExistingContact: true });
    const response = await requestContact(createContactApp(useCase), {
      mobile: " 13800000000 ",
      name: "Contact",
      orgCode: "SUP",
      username: "contender",
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: DirectoryErrorCode.MobileAlreadyExists });
    expect(await harness.db.select().from(users)).toMatchObject([{ username: "owner", mobile }]);
    expect(await harness.db.select().from(employments)).toEqual([]);
    expect(auditEvents).toEqual([]);
  });

  test("does not match contacts with missing phone numbers", async () => {
    const { useCase } = createUseCase({ readExistingContact: true });
    const app = createContactApp(useCase);
    for (const [username, mobile] of [
      ["first", " \t"],
      ["second", "\u00a0"],
    ] as const) {
      expect((await requestContact(app, { mobile, name: "Contact", orgCode: "SUP", username })).status).toBe(200);
    }
    expect(await harness.db.select().from(users).orderBy(users.id)).toMatchObject([
      { username: "first", mobile: null },
      { username: "second", mobile: null },
    ]);
  });

  test("reuses a mobile-matched User without rewriting its identity", async () => {
    const existing = await seedUser(harness.db, {
      username: "existing-user",
      name: "Existing Name",
      mobile: "13800000006",
    });
    const { useCase } = createUseCase();
    const result = await useCase.execute(
      {
        mobile: " 13800000006 ",
        name: "Different Name",
        orgCode: "SUP",
        username: "different-user",
      },
      contactOptions,
    );
    expect(result).toBe(true);

    const persistedUsers = await harness.db.select().from(users);
    const persistedEmployments = await harness.db.select().from(employments);
    expect(persistedUsers).toMatchObject([
      {
        id: existing.id,
        username: "existing-user",
        name: "Existing Name",
      },
    ]);
    expect(persistedEmployments).toMatchObject([{ userId: existing.id }]);
  });
});

function createUseCase({ readExistingContact = false, delayLockedMobileMiss = false } = {}) {
  const auditEvents: AuditLogInput[] = [];
  const pendingSubjectAccessReceipts = [...subjectAccessMutationReceipts];
  const useCase = createRegisterPurveyorContactUseCase({
    auditLogWriter: {
      recordAuditLog: mock(async (event) => {
        auditEvents.push(event);
      }),
    },
    config: { nodeEnv: "test" },
    mobileService: {
      getPurveyorWelcomeMessage: mock(() => "welcome"),
      sendMessage: mock(async () => true),
    },
    random: {
      uuid: () => {
        const receipt = pendingSubjectAccessReceipts.shift();
        if (receipt === undefined) throw new Error("Subject Access receipt fixture is exhausted");
        return receipt.subjectIdentifier;
      },
    },
    subjectAccessLifecycle: {
      async run(input) {
        const receipt = subjectAccessMutationReceipts.find(
          (candidate) => candidate.subjectIdentifier === input.subjectIdentifier,
        );
        if (receipt === undefined) {
          throw new Error(
            `Subject Access lifecycle received an unknown Subject Identifier: ${input.subjectIdentifier}`,
          );
        }
        return await input.mutate(receipt);
      },
    },
    uow: createUnitOfWork<DbClient, RegisterPurveyorContactTransactionPorts>({
      db: harness.db,
      logger: {
        error: mock(() => undefined),
        warn: mock(() => undefined),
      },
      createTxPorts: (tx) => createTransactionPorts(tx, delayLockedMobileMiss),
    }),
    userReader: {
      getActiveUserByMobile: readExistingContact
        ? createUserRepository(harness.db).getUserByMobile
        : mock(async () => null),
    },
  });
  return { auditEvents, useCase };
}

function createContactApp(useCase: ReturnType<typeof createRegisterPurveyorContactUseCase>) {
  const app = new Hono();
  app.onError(createErrorHandler({ error: mock(), warn: mock(), info: mock() } as never));
  app.route(
    "/internal",
    createUserRoute(
      createUserHandlers({
        registerPurveyorContact: useCase,
      } as never),
    ),
  );
  return app;
}

async function requestContact(app: Hono, body: unknown) {
  return await app.request("http://localhost/internal/users/purveyor/contacts", {
    method: "POST",
    headers: {
      Client: "portal",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function createTransactionPorts(tx: DbClient, delayLockedMobileMiss: boolean): RegisterPurveyorContactTransactionPorts {
  const repository = createUserRepository(tx);
  return {
    employmentRepository: createEmploymentRepository(tx),
    organizationRepository: createOrganizationRepository(tx),
    positionRepository: createPositionRepository(tx),
    subjectAccessMutation: {
      async runMutation(_receipt, mutation, resolveTarget) {
        const result = await mutation();
        resolveTarget(result);
        return result;
      },
    },
    userDocumentInvalidation: {
      recordChanges: mock(async () => undefined),
    },
    userRepository: {
      ...repository,
      async getUserByMobile(currentMobile: string) {
        const user = await repository.getUserByMobile(currentMobile);
        if (delayLockedMobileMiss && user === null) await tx.execute(sql`select pg_sleep(0.1)`);
        return user;
      },
    },
  };
}
