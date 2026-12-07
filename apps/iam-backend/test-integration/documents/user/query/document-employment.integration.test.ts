import { afterAll, beforeAll, expect, test } from "bun:test";
import { createOrganizationResponsibilityResolver } from "@backend/directory/assignment-resolution/organization-responsibility";
import { createRoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import {
  createUserDocumentSearchRepository,
  createUserDocumentSearchService,
  UserDocumentSearchRequestSchema,
} from "@backend/documents/core/user";
import {
  and,
  is,
  not,
  predicate,
  within,
  withinEmployment,
} from "@backend/documents/core/user/__tests__/filter-fixture";
import { createUserDocumentRowRepository } from "@backend/documents/core/user/publication/user-document-row.repository";
import { createUserDocumentBuilder } from "@backend/documents/core/user/worker";
import type { DbClient } from "@backend/platform/db";
import { employments, organizationResponsibilityAssignments, positions } from "@backend/platform/db/schema/public";
import {
  seedClient,
  seedDefaultOrganizationResponsibilityTypes,
  seedOrganization,
  seedOrgTree,
  seedRole,
  seedRoleAssignment,
  seedUser,
} from "@backend/platform/db/testing/seed";
import {
  EmploymentStatus,
  OrganizationLevel,
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationType,
  PositionStatus,
  RoleAssignmentTargetType,
  UserDocumentSchema,
  UserStatus,
  UserType,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { inArray } from "drizzle-orm";
import { runInRollback } from "../../support/documents-testkit";
import type { PostgresTestHarness } from "../support/postgres-test-harness";
import { createPostgresTestHarness } from "../support/postgres-test-harness";

const now = new Date("2026-08-22T12:00:00.000Z");
const aliceBase = {
  subjectIdentifier: "5ee46272-9123-4ec3-9d8d-8a7a6ac7f888",
  username: "alice",
  name: "Alice",
  mobile: null,
  wxId: "wx-alice",
};
let harness: PostgresTestHarness;
let query: ReturnType<typeof createUserDocumentSearchService>;
let candidate: Awaited<ReturnType<ReturnType<typeof createUserDocumentBuilder>["buildOne"]>>;

beforeAll(async () => {
  harness = await createPostgresTestHarness();
  await seedEmploymentProjectionGraph();
  await seedResponsibilityGraph();
  const { builder, candidatePersistence } = createTracer();
  candidate = await builder.buildOne({ userId: 1, sourceVersion: "1" });
  if (!candidate) throw new Error("Missing seeded candidate");
  await candidatePersistence.upsert(candidate);
  query = createUserDocumentSearchService({ documentRepository: createUserDocumentSearchRepository(harness.db) });
});

afterAll(async () => {
  await harness?.close();
});

const expectedResponsibilities = [
  {
    type: { code: "head", name: "负责人" },
    targetOrganization: publicOrganization("target-a", "Target A", ["target-root", "Target root"]),
  },
  {
    type: { code: "supervising", name: "分管领导" },
    targetOrganization: publicOrganization("target-b", "Target B", ["target-root", "Target root"]),
  },
];

test("publishes the public responsibility facts and ordered target paths", () => {
  expect(candidate?.document?.employments[0]?.responsibilities).toEqual(expectedResponsibilities);
});

test("publishes enabled employment after its cutoff and strips identity and period fields", () =>
  runInRollback(harness.db, async (db) => {
    await harness.db
      .update(employments)
      .set({ status: EmploymentStatus.Enable })
      .where(inArray(employments.id, [103, 104]));
    const result = await createTracer(db).builder.buildOne({ userId: 1, sourceVersion: "2" });
    expect(result?.document).toEqual({
      ...aliceBase,
      userType: UserType.Formal,
      status: UserStatus.Enable,
      employments: [
        {
          isPrimary: true,
          organization: publicOrganization("org-effective", "Organization effective", [
            "org-root",
            "Organization root",
          ]),
          position: { code: "position-effective", name: "Position effective" },
          clientRoles: { "c:profile-client": ["role-effective"] },
          globalRoles: [],
          responsibilities: expectedResponsibilities,
        },
        ...[1, 3, 4, 5].map((index) => ({
          isPrimary: false,
          organization: publicOrganization(`org-${index}`, `Organization ${index}`),
          position: { code: `position-${index}`, name: `Position ${index}` },
          clientRoles: Object.fromEntries(index === 1 ? [["c:profile-client", ["role-second"]]] : []),
          globalRoles: [],
          responsibilities: [],
        })),
      ],
    });
  }));

const onOrgPath = (where: unknown) => withinEmployment(within("organization.path", where));
const head = is("type.code", "head");
const targetB = is("targetOrganization.code", "target-b");
const responsibility = (where: unknown) => within("responsibilities", where);
const effectiveOrg = is("organization.code", "org-effective");
const otherPosition = is("position.code", "position-1");
const hasRoles = (op: "containsAny" | "containsAll", ...roles: string[]) =>
  withinEmployment(predicate("roles", op, roles));
const role = "role-effective";

test.each([
  ["root path", onOrgPath(is("code", "org-root")), true],
  ["target path", onOrgPath(is("code", "org-effective")), true],
  ["path distance", onOrgPath(and(is("code", "org-root"), is("distanceToTarget", 1))), true],
  ["distance membership", onOrgPath(predicate("distanceToTarget", "in", [99, 1, 1])), true],
  ["primary membership", withinEmployment(predicate("isPrimary", "in", [false, true, true])), true],
  ["outside path", onOrgPath(is("code", "org-other")), false],
  ["same responsibility", withinEmployment(responsibility(and(head, targetB))), false],
  ["independent responsibilities", withinEmployment(and(responsibility(head), responsibility(targetB))), true],
  [
    "responsibility subtree",
    withinEmployment(responsibility(within("targetOrganization.path", is("code", "target-root")))),
    true,
  ],
  ["negated existence", not(withinEmployment(responsibility(head))), false],
  ["negated responsibility", withinEmployment(responsibility(not(head))), true],
  ["same employment", withinEmployment(and(effectiveOrg, otherPosition)), false],
  ["independent employments", and(withinEmployment(effectiveOrg), withinEmployment(otherPosition)), true],
  [
    "complete employment",
    withinEmployment(
      and(
        is("isPrimary", true),
        effectiveOrg,
        is("organization.name", "Organization effective"),
        is("organization.type", OrganizationType.Department),
        is("position.code", "position-effective"),
        is("position.name", "Position effective"),
        predicate("roles", "containsAll", [role]),
      ),
    ),
    true,
  ],
  ["role containsAny", hasRoles("containsAny", "missing-role", role, role), true],
  ["role containsAll", hasRoles("containsAll", role, role), true],
  ["role missing from containsAll", hasRoles("containsAll", role, "missing-role"), false],
] as const)("preserves filter scope and semantics for %s", async (_, filter, matches) => {
  const { items } = await query.searchDocuments(
    { filter, select: Object.keys(UserDocumentSchema.shape) },
    "profile-client",
  );
  expect(items).toMatchObject(matches ? [aliceBase] : []);
});

test("deduplicates role predicates during normalization", () => {
  const { filter } = UserDocumentSearchRequestSchema.parse({
    filter: hasRoles("containsAny", "missing-role", role, role),
  });
  expect<unknown>(filter).toEqual(hasRoles("containsAny", "missing-role", role));
});

test("rejects a retired authorization condition without broadening a matching user query", async () => {
  const filter = and(is("username", "alice"), withinEmployment(predicate("privileges", "containsAny", ["read"])));
  const failure = await captureRejection(query.searchDocuments({ filter }, "profile-client"));
  expect(failure).toMatchObject({ httpStatus: 422, code: "COMMON.VALIDATION_FAILED" });
});

function publicOrganization(code: string, name: string, parent?: [string, string]) {
  const type = OrganizationType.Department;
  return {
    code,
    name,
    type,
    path: [
      ...(parent
        ? [{ code: parent[0], name: parent[1], type, level: OrganizationLevel.One, distanceToTarget: 1 }]
        : []),
      { code, name, type, level: parent ? OrganizationLevel.Two : OrganizationLevel.One, distanceToTarget: 0 },
    ],
  };
}

function createTracer(db: DbClient = harness.db) {
  return {
    builder: createUserDocumentBuilder({
      db: db,
      roleAssignmentResolver: createRoleAssignmentResolver(db),
      responsibilityResolver: createOrganizationResponsibilityResolver(db),
      clock: { nowDate: () => now },
      config: { batchSize: 100 },
    }),
    candidatePersistence: createUserDocumentRowRepository(db),
  };
}

async function seedEmploymentProjectionGraph() {
  await seedUser(harness.db, {
    id: 1,
    subjectIdentifier: "5ee46272-9123-4ec3-9d8d-8a7a6ac7f888",
    username: "alice",
    name: "Alice",
    mobile: null,
    wxId: "wx-alice",
    userType: UserType.Formal,
    status: UserStatus.Enable,
  });
  await harness.db.insert(positions).values(
    Array.from({ length: 7 }, (_, index) => ({
      id: 10 + index,
      posCode: index === 0 ? "position-effective" : `position-${index}`,
      posName: index === 0 ? "Position effective" : `Position ${index}`,
      status: PositionStatus.Enable,
    })),
  );
  await seedOrgTree(harness.db, {
    id: 19,
    orgCode: "org-root",
    orgName: "Organization root",
    children: [{ id: 20, orgCode: "org-effective", orgName: "Organization effective" }],
  });
  for (let index = 1; index < 7; index++) {
    await seedOrganization(harness.db, {
      id: 20 + index,
      orgCode: `org-${index}`,
      orgName: `Organization ${index}`,
    });
  }
  await harness.db
    .insert(employments)
    .values([
      employment({ id: 100, offset: 0, isPrimary: true }),
      employment({ id: 101, offset: 1 }),
      employment({ id: 102, offset: 2, status: EmploymentStatus.Disable }),
      employment({ id: 103, offset: 3, status: EmploymentStatus.Pause, startTime: "2026-08-23" }),
      employment({ id: 104, offset: 4, status: EmploymentStatus.Pause, endTime: "2026-08-21" }),
      employment({ id: 105, offset: 5, endTime: "2026-08-23" }),
      employment({ id: 106, offset: 6, isDelete: true }),
    ]);
  await seedClient(harness.db, {
    id: 1,
    clientCode: "profile-client",
    clientName: "Profile client",
    clientSecret: "test-secret",
    extAttributes: {},
  });
  await seedRole(harness.db, { id: 200, roleCode: "role-effective", roleName: "Effective role", clientId: 1 });
  await seedRole(harness.db, { id: 201, roleCode: "role-second", roleName: "Second role", clientId: 1 });
  await seedRoleAssignment(harness.db, { roleId: 200, targetType: RoleAssignmentTargetType.Employment, targetId: 100 });
  await seedRoleAssignment(harness.db, { roleId: 201, targetType: RoleAssignmentTargetType.Employment, targetId: 101 });
}

async function seedResponsibilityGraph() {
  await seedDefaultOrganizationResponsibilityTypes(harness.db);
  await seedOrgTree(harness.db, {
    id: 30,
    orgCode: "target-root",
    orgName: "Target root",
    children: [
      { id: 31, orgCode: "target-a", orgName: "Target A" },
      { id: 32, orgCode: "target-b", orgName: "Target B" },
    ],
  });
  await harness.db.insert(organizationResponsibilityAssignments).values([
    {
      employmentId: 100,
      typeCode: "head",
      openCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
      targetOrganizationId: 31,
      status: OrganizationResponsibilityAssignmentStatus.Enable,
      startTime: new Date("2026-08-01T00:00:00.000Z"),
    },
    {
      employmentId: 100,
      typeCode: "supervising",
      openCardinality: OrganizationResponsibilityAssignmentCardinality.Multiple,
      targetOrganizationId: 32,
      status: OrganizationResponsibilityAssignmentStatus.Enable,
      startTime: new Date("2026-08-01T00:00:00.000Z"),
    },
  ]);
}

function employment(input: {
  id: number;
  offset: number;
  status?: EmploymentStatus;
  isPrimary?: boolean;
  startTime?: string;
  endTime?: string;
  isDelete?: boolean;
}) {
  return {
    id: input.id,
    userId: 1,
    posId: 10 + input.offset,
    orgId: 20 + input.offset,
    status: input.status ?? EmploymentStatus.Enable,
    isPrimary: input.isPrimary ?? false,
    startTime: input.startTime ?? "2026-08-01",
    endTime: input.endTime ?? null,
    isDelete: input.isDelete ?? false,
  };
}
