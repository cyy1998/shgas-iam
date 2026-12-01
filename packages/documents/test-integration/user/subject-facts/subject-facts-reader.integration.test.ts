import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { createPermittedClientSubjectProjectionService } from "@iam/client-subject-projection";
import { OrganizationResponsibilityTypeCode, OrganizationType, UserStatus } from "@iam/contracts";
import { UserDocumentRebuildReason, UserDocumentWorkStatus, userDocuments } from "@iam/db/schema";
import { publishUserDocument, seedUserDocumentV2, userDocumentPublicationValues } from "@iam/documents/testing";
import { createInternalUserDocumentQueryRepository, createInternalUserDocumentQueryService } from "../../../src/user";
import { publication } from "../../../src/user/__tests__/document-fixture";
import { USER_DOCUMENT_SCHEMA_VERSION } from "../../../src/user/index";
import { createUserDocumentQueryRepository } from "../../../src/user/query/user-document-query.repository";
import { createSubjectAccessAuthorityRepository } from "../../../src/user/subject-access/subject-access-authority.repository";
import { createSubjectFactsReader } from "../../../src/user/subject-facts";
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
    await harness.reset();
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

  test("reads one strict v2 responsibility row and publishes its recorded version", async () => {
    await seedPublishedSubject(harness, "22");
    const publish = mock(async () => ({ status: "published" as const }));
    const reader = createSubjectFactsReader({
      db: harness.db,
      cache: {
        read: mock(async () => null),
        publish,
      },
    });

    const facts = await reader.read(SUBJECT_IDENTIFIER);

    expect(facts?.employments[0]?.responsibilities).toEqual([
      {
        type: {
          code: OrganizationResponsibilityTypeCode.Head,
          name: "负责人",
        },
        targetOrganization: {
          code: "target-a",
          name: "目标甲",
          type: OrganizationType.Department,
          path: [
            { level: 1, distanceToTarget: 0, code: "target-a", name: "目标甲", type: OrganizationType.Department },
          ],
        },
      },
    ]);
    expect(facts?.sourceVersion).toBe("22");
    expect(publish).toHaveBeenCalledTimes(1);
  });

  test("keeps special Client roles and sorted private responsibility attributes across PostgreSQL and Redis", async () => {
    const fixture = await seedUserDocumentV2(harness.db);
    const { userId, subjectIdentifier, username, mobile, sourceVersion, clientCodes } = fixture;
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
      const permission = {};
      const projection = createPermittedClientSubjectProjectionService({
        subjectFacts: { read: async () => sharedFacts },
        assertPermission(value) {
          if (value !== permission) throw new Error("Permission required");
        },
      });
      const detail = createInternalUserDocumentQueryService({
        documentRepository: createInternalUserDocumentQueryRepository(harness.db),
      });
      const narrow = createUserDocumentQueryRepository(harness.db);
      expect(await narrow.getCurrentLoginProfileByUserId(userId)).toEqual({ username, name: "Split User", mobile });
      expect(await narrow.getCurrentMobileByUsername(username)).toEqual({ mobile });
      for (const [index, clientCode] of clientCodes.entries()) {
        const directory = await detail.getDetailByUsername(username, clientCode);
        const secondaryRoles = index === 0 ? ["role-secondary"] : [];
        expect(directory.employments.map(({ roles }) => roles)).toEqual([
          [`role-${index + 1}`, "global:reader"],
          secondaryRoles,
        ]);
        const input = {
          subjectIdentifier,
          clientCode,
          selection: { catalogVersion: 3, optionalClaims: ["profile:employments", "iam:authorization"] },
        } as const;
        const included = await projection.resolve({ ...input, includeCustomAttributes: true }, permission);
        const hidden = await projection.resolve({ ...input, includeCustomAttributes: false }, permission);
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
        expect(directory.employments[0]?.responsibilities[0]?.targetOrganization).not.toHaveProperty(
          "customAttributes",
        );
        expect(sharedFacts?.employments[0]?.responsibilities[0]?.targetOrganization.customAttributes).toEqual({
          floor: 0,
        });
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
    const permission = {};
    const projection = createPermittedClientSubjectProjectionService({
      subjectFacts: reader,
      assertPermission(value: object) {
        if (value !== permission) throw new Error("permission required");
      },
    });
    const input = {
      subjectIdentifier: SUBJECT_IDENTIFIER,
      clientCode: "console",
      selection: { catalogVersion: 3, optionalClaims: ["profile:name", "iam:authorization"] },
    } as const;
    const fromDatabase = await projection.resolve(input, permission);
    const fromCache = await projection.resolve(input, permission);
    expect(fromDatabase).toMatchObject({
      name: "Alice",
      authorization: { roles: ["operator"] },
    });
    expect(fromCache).toEqual(fromDatabase);
  });
});

async function seedLegacyPublishedSubject(
  harness: Awaited<ReturnType<typeof createPostgresTestHarness>>,
  version: string,
) {
  await harness.db.insert(userDocuments).values({
    userId: 1,
    subjectIdentifier: SUBJECT_IDENTIFIER,
    schemaVersion: 1,
    sourceVersion: version,
    publishedAt: REBUILT_AT,
    searchVisible: false,
  });
  await harness.sql`
    INSERT INTO user_document_rebuild_state (
      user_id,
      version,
      status,
      reason_codes,
      dirty_at,
      processed_at
    )
    VALUES (
      1,
      ${version},
      ${UserDocumentWorkStatus.Processed},
      ${JSON.stringify([UserDocumentRebuildReason.UserUpdated])}::jsonb,
      ${REBUILT_AT.toISOString()},
      ${REBUILT_AT.toISOString()}
    )
  `;
}

async function seedPublishedSubject(harness: Awaited<ReturnType<typeof createPostgresTestHarness>>, version: string) {
  const responsibilities = [
    {
      type: {
        code: OrganizationResponsibilityTypeCode.Head,
        name: "负责人",
      },
      targetOrganization: {
        code: "target-a",
        name: "目标甲",
        type: OrganizationType.Department,
        path: [{ level: 1, distanceToTarget: 0, code: "target-a", name: "目标甲", type: OrganizationType.Department }],
      },
    },
  ];
  const subjectFacts = {
    employments: [
      {
        isPrimary: true,
        organization: {
          code: "org-a",
          name: "甲部门",
          type: OrganizationType.Department,
          path: [{ level: 1, distanceToTarget: 0, code: "org-a", name: "甲部门", type: OrganizationType.Department }],
        },
        position: { code: "position-a", name: "甲岗位" },
        clientRoles: { "c:console": ["operator"] },
        globalRoles: [],
        responsibilities,
      },
    ],
  };
  const base = publication(1, version);
  await harness.db.insert(userDocuments).values(
    userDocumentPublicationValues({
      ...base,
      subjectIdentifier: SUBJECT_IDENTIFIER,
      publishedAt: REBUILT_AT,
      document: {
        ...base.document,
        subjectIdentifier: SUBJECT_IDENTIFIER,
        username: "alice",
        name: "Alice",
        employments: subjectFacts.employments,
      },
    }),
  );
  await harness.sql`
    INSERT INTO user_document_rebuild_state (
      user_id,
      version,
      status,
      reason_codes,
      dirty_at,
      processed_at
    )
    VALUES (
      1,
      ${version},
      ${UserDocumentWorkStatus.Processed},
      ${JSON.stringify([UserDocumentRebuildReason.UserUpdated])}::jsonb,
      ${REBUILT_AT.toISOString()},
      ${REBUILT_AT.toISOString()}
    )
  `;
}
