import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { ResolveClientSubjectInput } from "@iam/client-subject-projection";
import { createPermittedClientSubjectProjectionService } from "@iam/client-subject-projection";
import { OrganizationResponsibilityTypeCode, UserStatus } from "@iam/contracts";
import {
  UserDocumentRebuildReason,
  UserDocumentWorkStatus,
  userDocumentRebuildStates,
  userDocuments,
} from "@iam/db/schema";
import { publishUserDocument, seedUserDocumentV2, userDocumentPublicationValues } from "@iam/documents/testing";
import { organization, publication } from "../../../src/user/__tests__/document-fixture";
import { USER_DOCUMENT_SCHEMA_VERSION } from "../../../src/user/index";
import { createSubjectAccessAuthorityRepository } from "../../../src/user/subject-access/subject-access-authority.repository";
import { createSubjectFactsReader } from "../../../src/user/subject-facts";
import { resetUserDocuments } from "../../support/documents-testkit";
import { createPostgresTestHarness } from "../support/postgres-test-harness";
import { createRedisTestHarness } from "../support/redis-test-harness";

const SUBJECT_IDENTIFIER = "62b1eede-a7a5-4b6a-a716-54e3314f790f";
const REBUILT_AT = new Date("2026-07-31T10:00:00.000Z");

describe("Subject Facts PostgreSQL reader", () => {
  let harness: Awaited<ReturnType<typeof createPostgresTestHarness>>;

  beforeAll(async () => {
    harness = await createPostgresTestHarness();
  });

  beforeEach(async () => {
    await resetUserDocuments(harness);
  });

  afterAll(async () => {
    if (harness) await harness.close();
  });

  test("rejects a published V1 row without fallback or cache publication", async () => {
    await seedLegacyPublishedSubject(harness, "21");
    const publish = mock(async () => ({ status: "published" as const }));
    const reader = createSubjectFactsReader({
      db: harness.db,
      cache: {
        read: mock(async () => null),
        publish,
      },
    });

    const facts = await reader.read(SUBJECT_IDENTIFIER);

    expect(facts).toBeNull();
    expect(publish).not.toHaveBeenCalled();
  });

  test("keeps special Client roles and sorted private responsibility attributes across PostgreSQL and Redis", async () => {
    const fixture = await seedUserDocumentV2(harness.db);
    const { userId, subjectIdentifier, sourceVersion, clientCodes } = fixture;
    await publishUserDocument(harness.db, userId, sourceVersion);
    const [row] = await harness.db.select().from(userDocuments);
    expect(row?.employmentRoles).toEqual({
      global: [["global:reader"], []],
      clients: {
        "c:__proto__": [["role-1"], ["role-secondary"]],
        "c:colon:client": [["role-2"], []],
        [`c:${clientCodes[2]}`]: [["role-3"], []],
      },
    });
    expect(row?.roleKeys).toEqual(
      [
        "c:12:colon:client:role-2",
        `c:256:${clientCodes[2]}:role-3`,
        "c:9:__proto__:role-1",
        "c:9:__proto__:role-secondary",
        "g:global:reader",
      ].toSorted(),
    );
    expect(row?.orgPathCodes).toEqual(["HOLDER"]);
    expect(row?.customAttributes).toEqual({ remote: false });
    expect(row?.responsibilityTargetOrgAttrs).toEqual([
      { employmentIndex: 0, responsibilityIndex: 0, customAttributes: { floor: 0 } },
      { employmentIndex: 0, responsibilityIndex: 1, customAttributes: { floor: 2 } },
    ]);
    expect(JSON.stringify(row?.publicEmployments)).not.toMatch(/customAttributes|clientRoles|globalRoles|"roles"/u);

    const redis = createRedisTestHarness();
    try {
      const scope = await redis.createScope();
      const authority = createSubjectAccessAuthorityRepository({
        db: harness.db,
        subjectFactsPublisher: scope.firstFactsPublisher,
      });
      const current = await authority.resolve(subjectIdentifier);
      expect(current).toEqual({ accountState: "enabled", factsState: "current" });
      const cached = await scope.readPublishedUserDocumentRecord(subjectIdentifier);
      expect(cached?.kind).toBe("document");
      const reader = createSubjectFactsReader({ db: harness.db, cache: scope.secondCache });
      const sharedFacts = await reader.read(subjectIdentifier);
      const project = forSubject({ read: async () => sharedFacts });
      for (const [index, clientCode] of clientCodes.entries()) {
        const secondaryRoles = index === 0 ? ["role-secondary"] : [];
        const input = {
          subjectIdentifier,
          clientCode,
          selection: { catalogVersion: 3, optionalClaims: ["profile:employments", "iam:authorization"] },
        } as const;
        const included = await project({ ...input, includeCustomAttributes: true });
        const hidden = await project({ ...input, includeCustomAttributes: false });
        expect(included.authorization?.roles).toEqual(["global:reader", `role-${index + 1}`, ...secondaryRoles]);
        expect(
          included.employments?.[0]?.responsibilities.map(({ targetOrganization }) => [
            targetOrganization.code,
            targetOrganization.customAttributes,
          ]),
        ).toEqual([
          ["TARGET-A", { floor: 0 }],
          ["TARGET-Z", { floor: 2 }],
        ]);
        expect(hidden.employments?.[0]?.responsibilities[0]?.targetOrganization).not.toHaveProperty("customAttributes");
      }
    } finally {
      await redis.close();
    }
  });

  test.each([
    UserDocumentWorkStatus.Pending,
    UserDocumentWorkStatus.Processing,
    UserDocumentWorkStatus.Failed,
    UserDocumentWorkStatus.Processed,
    null,
  ])("delivers published authorization from PostgreSQL and cache while Dirty is %s", async (status) => {
    await seedPublishedSubject(harness, "22");
    if (status === null) {
      await harness.sql`DELETE FROM user_document_rebuild_state WHERE user_id = 1`;
    } else {
      await harness.sql`UPDATE user_document_rebuild_state SET version = 23, status = ${status},
        processing_token = CASE WHEN ${status} = 'processing' THEN gen_random_uuid() ELSE NULL END,
        processing_started_at = CASE WHEN ${status} = 'processing' THEN NOW() ELSE NULL END WHERE user_id = 1`;
    }
    let cached: string | null = null;
    const reader = createSubjectFactsReader({
      db: harness.db,
      cache: {
        read: async () => cached,
        publish: async (record) => {
          cached = JSON.stringify(record);
          return { status: "published" };
        },
      },
    });
    const project = forSubject(reader);
    const input = {
      subjectIdentifier: SUBJECT_IDENTIFIER,
      clientCode: "console",
      selection: { catalogVersion: 3, optionalClaims: ["profile:name", "iam:authorization"] },
    } as const;
    const fromDatabase = await project(input);
    const fromCache = await project(input);
    expect(fromDatabase).toMatchObject({
      name: "Alice",
      authorization: { roles: ["operator"] },
    });
    expect(fromCache).toEqual(fromDatabase);
    const facts = await reader.read(SUBJECT_IDENTIFIER);
    expect(facts?.sourceVersion).toBe("22");
    expect(facts?.employments[0]?.responsibilities).toEqual([headAssignment]);
  });
});

function forSubject(subjectFacts: Pick<ReturnType<typeof createSubjectFactsReader>, "read">) {
  const permission = {};
  const projection = createPermittedClientSubjectProjectionService({
    subjectFacts,
    assertPermission(value) {
      if (value !== permission) throw new Error("permission required");
    },
  });
  return (input: ResolveClientSubjectInput) => projection.resolve(input, permission);
}

function namedOrganization(code: string, name: string) {
  const org = organization(code);
  return { ...org, name, path: org.path.map((node) => ({ ...node, name })) };
}

const headAssignment = {
  type: { code: OrganizationResponsibilityTypeCode.Head, name: "负责人" },
  targetOrganization: namedOrganization("target-a", "目标甲"),
};

type Harness = Awaited<ReturnType<typeof createPostgresTestHarness>>;

function seedProcessedWork(harness: Harness, version: string) {
  return harness.db.insert(userDocumentRebuildStates).values({
    userId: 1,
    version,
    status: UserDocumentWorkStatus.Processed,
    reasonCodes: [UserDocumentRebuildReason.UserUpdated],
    dirtyAt: REBUILT_AT,
    processedAt: REBUILT_AT,
  });
}

async function seedLegacyPublishedSubject(harness: Harness, version: string) {
  await harness.db.insert(userDocuments).values({
    userId: 1,
    subjectIdentifier: SUBJECT_IDENTIFIER,
    schemaVersion: 1,
    sourceVersion: version,
    publishedAt: REBUILT_AT,
    searchVisible: false,
  });
  await seedProcessedWork(harness, version);
}

async function seedPublishedSubject(harness: Harness, version: string) {
  const base = publication(1, version);
  const document = {
    ...base.document,
    subjectIdentifier: SUBJECT_IDENTIFIER,
    username: "alice",
    name: "Alice",
    employments: [
      {
        isPrimary: true,
        organization: namedOrganization("org-a", "甲部门"),
        position: { code: "position-a", name: "甲岗位" },
        clientRoles: { "c:console": ["operator"] },
        globalRoles: [],
        responsibilities: [headAssignment],
      },
    ],
  };
  await harness.db.insert(userDocuments).values(
    userDocumentPublicationValues({
      ...base,
      subjectIdentifier: SUBJECT_IDENTIFIER,
      publishedAt: REBUILT_AT,
      document,
    }),
  );
  await seedProcessedWork(harness, version);
}
