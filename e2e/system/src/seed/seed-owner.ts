import { USER_DOCUMENT_SCHEMA_VERSION } from "@iam/backend/documents/core/user";
import { createSubjectFactsRedisInspector } from "@iam/backend/documents/core/user/subject-facts";
import type { CreateUserDocumentWorkerModuleInput } from "@iam/backend/documents/jobs/documents/user";
import { createUserDocumentWorkerModule } from "@iam/backend/documents/jobs/documents/user";
import { createSubjectAccessBootstrap } from "@iam/backend/identity/subject-access/redis";
import type { Database } from "@iam/backend/platform/db";
import {
  clients,
  employments,
  organizationClosures,
  organizations,
  positions,
  roles,
  UserDocumentWorkStatus,
  userDocumentRebuildStates,
  userDocuments,
  users,
} from "@iam/backend/platform/db/schema/public";
import { roleAssignments } from "@iam/backend/platform/db/schema/role-assignments";
import {
  EmploymentStatus,
  OrganizationLevel,
  OrganizationStatus,
  OrganizationType,
  PositionStatus,
  RoleAssignmentTargetType,
  RoleStatus,
} from "@iam/contracts-core";
import { hash as hashSecret } from "bcrypt-ts";
import { and, eq, inArray } from "drizzle-orm";
import type { Redis } from "ioredis";
import { createE2ESeedSubjects, type E2EScenarioOwner, type E2EScenarioReferences } from "./seed.ts";
import { createSeedClients, createSeedUsers } from "./seed-fixtures.ts";

export interface CreateProductionE2EScenarioOwnerInput {
  db: Database;
  redis: Redis;
  queueRedis: CreateUserDocumentWorkerModuleInput["redis"];
  clock: { nowDate: () => Date };
  random: { uuid: () => string };
  passwordHashCost: number;
}

export function createProductionE2EScenarioOwner(input: CreateProductionE2EScenarioOwnerInput): E2EScenarioOwner {
  const subjectAccess = createSubjectAccessBootstrap({
    redis: input.redis,
    random: input.random,
  });
  const subjectFactsInspector = createSubjectFactsRedisInspector(input.redis);

  async function establish(scenario: Parameters<E2EScenarioOwner["establish"]>[0]) {
    const { runId } = scenario;
    const passwordHash = await hashSecret(scenario.adminPassword, input.passwordHashCost);
    await input.db.transaction(async (tx) => {
      const clientRows = await tx
        .insert(clients)
        .values(createSeedClients(scenario, input))
        .returning({ id: clients.id, clientCode: clients.clientCode });
      const adminClient = clientRows.find((client) => client.clientCode === scenario.adminClientCode);
      if (!adminClient) throw new Error("E2E Admin Client was not created");

      const [organization] = await tx
        .insert(organizations)
        .values({
          orgCode: scenario.organizationCode,
          orgName: `E2E Organization ${runId}`,
          parentId: -1,
          businessParentId: -1,
          path: "/pending",
          level: OrganizationLevel.One,
          orgType: OrganizationType.Company,
          status: OrganizationStatus.Enable,
          isEntity: true,
        })
        .returning({ id: organizations.id });
      if (!organization) throw new Error("E2E Organization was not created");
      const orgId = organization.id;
      await tx
        .update(organizations)
        .set({ path: `/${orgId}` })
        .where(eq(organizations.id, orgId));
      await tx.insert(organizationClosures).values({ ancestorId: orgId, descendantId: orgId, depth: 0 });

      const [position] = await tx
        .insert(positions)
        .values({
          posCode: scenario.positionCode,
          posName: `E2E Position ${runId}`,
          status: PositionStatus.Enable,
        })
        .returning({ id: positions.id });
      if (!position) throw new Error("E2E Position was not created");

      const userRows = await tx
        .insert(users)
        .values(createSeedUsers(scenario, passwordHash))
        .returning({ id: users.id, subjectIdentifier: users.subjectIdentifier });
      const admin = userRows.find((user) => user.subjectIdentifier === scenario.adminSubjectIdentifier);
      if (!admin) throw new Error("E2E Admin user was not created");

      const [employment] = await tx
        .insert(employments)
        .values({
          userId: admin.id,
          orgId,
          posId: position.id,
          isPrimary: true,
          status: EmploymentStatus.Enable,
        })
        .returning({ id: employments.id });
      const [role] = await tx
        .insert(roles)
        .values({
          roleCode: scenario.adminRoleCode,
          roleName: `E2E Admin Role ${runId}`,
          clientId: adminClient.id,
          status: RoleStatus.Enable,
        })
        .returning({ id: roles.id });
      if (!employment || !role) throw new Error("E2E Admin employment or role was not created");
      await tx.insert(roleAssignments).values({
        roleId: role.id,
        targetType: RoleAssignmentTargetType.Employment,
        targetId: employment.id,
        includeDescendants: false,
      });

      await tx.insert(userDocuments).values({
        userId: admin.id,
        subjectIdentifier: scenario.adminSubjectIdentifier,
        // Exercise backfill when an older storage layout already has an advanced publication version.
        schemaVersion: 1,
        sourceVersion: "7",
        searchVisible: false,
        publishedAt: input.clock.nowDate(),
      });
    });

    const seedSubjects = createE2ESeedSubjects(scenario);
    await enqueueSeedUserDocuments(input, seedSubjects.length);

    await waitForPublishedUserDocuments(scenario);
    await seedSubjectAccess(seedSubjects);
  }

  async function seedSubjectAccess(subjects: ReturnType<typeof createE2ESeedSubjects>) {
    const access = await subjectAccess.seedMany(subjects, input.clock.nowDate());
    if (access.seeded !== subjects.length || access.retainedExisting !== 0) {
      throw new Error("E2E Subject Access bootstrap did not seed all users");
    }
  }

  async function waitForPublishedUserDocuments(references: E2EScenarioReferences) {
    const deadline = Date.now() + 30_000;
    const subjectIdentifiers = createE2ESeedSubjects(references).map((subject) => subject.subjectIdentifier);
    while (Date.now() < deadline) {
      const rows = await readSeedDocumentStates(subjectIdentifiers);
      const documents = new Map(rows.map((row) => [row.subjectIdentifier, row]));
      const facts = await subjectFactsInspector.inspectMany(subjectIdentifiers);
      if (
        subjectIdentifiers.every((subjectIdentifier, index) => {
          const row = documents.get(subjectIdentifier);
          const result = facts[index];
          return (
            row !== undefined &&
            row.documentSchemaVersion === USER_DOCUMENT_SCHEMA_VERSION &&
            row.documentVersion === row.version &&
            row.rebuildStatus === UserDocumentWorkStatus.Processed &&
            result?.status === "valid" &&
            result.record.kind === "document" &&
            result.record.subjectIdentifier === subjectIdentifier &&
            result.record.sourceVersion === row.documentVersion
          );
        })
      ) {
        return;
      }
      await Bun.sleep(250);
    }
    throw new Error("E2E production Worker did not publish all v2 User Documents before the deadline");
  }

  async function readSeedDocumentStates(subjectIdentifiers: string[]) {
    return await input.db
      .select({
        subjectIdentifier: users.subjectIdentifier,
        documentVersion: userDocuments.sourceVersion,
        documentSchemaVersion: userDocuments.schemaVersion,
        version: userDocumentRebuildStates.version,
        rebuildStatus: userDocumentRebuildStates.status,
      })
      .from(users)
      .innerJoin(
        userDocuments,
        and(eq(userDocuments.userId, users.id), eq(userDocuments.subjectIdentifier, users.subjectIdentifier)),
      )
      .innerJoin(userDocumentRebuildStates, eq(userDocumentRebuildStates.userId, users.id))
      .where(inArray(users.subjectIdentifier, subjectIdentifiers));
  }

  return { establish };
}

async function enqueueSeedUserDocuments(
  input: Pick<CreateProductionE2EScenarioOwnerInput, "db" | "redis" | "queueRedis" | "clock">,
  count: number,
) {
  const documentModule = createUserDocumentWorkerModule({
    db: input.db,
    redis: input.queueRedis,
    subjectFactsRedis: input.redis,
    subjectAccessRepair: { repairSubject: async () => undefined },
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    clock: input.clock,
    config: {
      concurrency: 1,
      rebuildBatchSize: 100,
      backfillBatchSize: 100,
    },
  });
  try {
    const backfill = await documentModule.maintenance.backfillAllUsers({ batchSize: 100 });
    if (backfill.enqueued !== count) throw new Error("E2E User Document backfill did not enqueue all seeded users");
  } finally {
    await documentModule.close();
  }
}
