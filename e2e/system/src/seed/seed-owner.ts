import { USER_DOCUMENT_SCHEMA_VERSION } from "@iam/backend/documents/core/user";
import { startDocumentQueue } from "@iam/backend/documents/jobs";
import { createUserDocumentRecorder } from "@iam/backend/documents/jobs/documents/user";
import { createSourceUnitOfWork, type Database } from "@iam/backend/platform/db";
import {
  clientSsoSecrets,
  clients,
  employments,
  organizationClosures,
  organizations,
  positions,
  roles,
  systemConfigSections,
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
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { hash as hashSecret } from "bcrypt-ts";
import { and, eq, inArray } from "drizzle-orm";
import { createE2ESeedSubjects, type E2EScenarioOwner, type E2EScenarioReferences } from "./seed.ts";
import { createSeedClients, createSeedUsers } from "./seed-fixtures.ts";

export interface CreateProductionE2EScenarioOwnerInput {
  db: Database;
  clock: { nowDate: () => Date };
  random: { uuid: () => string };
  passwordHashCost: number;
  ssoPepperHex: string;
}

export function createProductionE2EScenarioOwner(input: CreateProductionE2EScenarioOwnerInput): E2EScenarioOwner {
  async function establish(scenario: Parameters<E2EScenarioOwner["establish"]>[0]) {
    const { runId } = scenario;
    const passwordHash = await hashSecret(scenario.adminPassword, input.passwordHashCost);
    const boss = await startDocumentQueue({ db: input.db, logger: console });
    try {
      const record = createUserDocumentRecorder({ boss, clock: input.clock });
      await createSourceUnitOfWork(input.db, console).transaction(async (source) => {
        const tx = source.db;
        const humanVerification = { ...SYSTEM_CONFIG_DEFAULTS.human_verification, capEnabled: false };
        await tx
          .insert(systemConfigSections)
          .values({ sectionKey: "human_verification", value: humanVerification })
          .onConflictDoUpdate({
            target: systemConfigSections.sectionKey,
            set: { value: humanVerification },
          });

        const { rows, slots } = createSeedClients(scenario, input);
        const clientRows = await tx
          .insert(clients)
          .values(rows)
          .returning({ id: clients.id, clientCode: clients.clientCode });
        await tx.insert(clientSsoSecrets).values(slots);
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
          schemaVersion: 1,
          sourceVersion: "7",
          requestedVersion: "7",
          searchVisible: false,
          publishedAt: input.clock.nowDate(),
        });
        await record(
          source,
          userRows.map(({ id }) => ({ kind: "user", userId: id })),
        );
      });
    } finally {
      await boss.stop();
    }
    await waitForPublishedUserDocuments(scenario);
  }

  async function waitForPublishedUserDocuments(references: E2EScenarioReferences) {
    const deadline = Date.now() + 30_000;
    const subjectIdentifiers = createE2ESeedSubjects(references).map((subject) => subject.subjectIdentifier);
    while (Date.now() < deadline) {
      const rows = await readSeedDocumentStates(subjectIdentifiers);
      const documents = new Map(rows.map((row) => [row.subjectIdentifier, row]));
      if (
        subjectIdentifiers.every((subjectIdentifier) => {
          const row = documents.get(subjectIdentifier);
          return (
            row !== undefined &&
            row.documentSchemaVersion === USER_DOCUMENT_SCHEMA_VERSION &&
            row.documentVersion === row.version &&
            row.dirtyAt === null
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
        version: userDocuments.requestedVersion,
        dirtyAt: userDocuments.dirtyAt,
      })
      .from(users)
      .innerJoin(
        userDocuments,
        and(eq(userDocuments.userId, users.id), eq(userDocuments.subjectIdentifier, users.subjectIdentifier)),
      )
      .where(inArray(users.subjectIdentifier, subjectIdentifiers));
  }

  return { establish };
}
