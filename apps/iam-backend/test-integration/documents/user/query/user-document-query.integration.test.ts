import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  and,
  is,
  not,
  or,
  predicate,
  within,
  withinEmployment,
} from "@backend/documents/core/user/__tests__/filter-fixture";
import { type StoredUserDocument, USER_DOCUMENT_SCHEMA_VERSION } from "@backend/documents/core/user/document";
import { projectUserDocument } from "@backend/documents/core/user/document-query";
import { createUserDocumentRowRepository } from "@backend/documents/core/user/publication/user-document-row.repository";
import { createUserDocumentSearchRepository } from "@backend/documents/core/user/query/user-document-search.repository";
import { createUserDocumentSearchService } from "@backend/documents/core/user/query/user-document-search.service";
import { OrganizationResponsibilityTypeCode, OrganizationType, UserStatus, UserType } from "@iam/contracts-core";
import type { PostgresTestHarness } from "../support/postgres-test-harness";
import { createPostgresTestHarness } from "../support/postgres-test-harness";

let harness: PostgresTestHarness;

beforeAll(async () => {
  harness = await createPostgresTestHarness();
  await insertDocument(1, alice);
});

afterAll(async () => {
  await harness?.close();
});

test("role filtering and complete documents observe only the authenticated Client's ownership", async () => {
  const filter = withinEmployment(predicate("roles", "containsAny", ["alpha.secret"]));

  const hidden = await search("alpha", filter);
  const visible = await search("beta", filter);

  expect(hidden).toEqual([]);
  expect(visible).toHaveLength(1);
  expect(visible[0]?.employments.map((employment) => employment.roles)).toEqual([
    ["alpha.secret"],
    ["beta.secret"],
    [],
  ]);
  expect(projectUserDocument(alice, "alpha").employments.map((employment) => employment.roles)).toEqual([
    ["beta.owned"],
    ["operator"],
    [],
  ]);
});

test("boolean role predicates retain Client visibility and the same-employment scope", async () => {
  const north = is("organization.code", "north");
  const operator = predicate("roles", "containsAny", ["operator"]);
  const secret = withinEmployment(predicate("roles", "containsAny", ["alpha.secret"]));

  const sameEmployment = await search("alpha", withinEmployment(and(north, operator)));
  const independentEmployments = await search("alpha", and(withinEmployment(north), withinEmployment(operator)));
  const missingBothInOne = await search(
    "alpha",
    withinEmployment(predicate("roles", "containsAll", ["beta.owned", "operator"])),
  );
  const isolatedNegation = await search("alpha", and(not(secret), or(secret, withinEmployment(operator))));
  const otherClientNegation = await search("beta", not(secret));

  expect(sameEmployment).toEqual([]);
  expect(independentEmployments.map((document) => document.username)).toEqual(["alice"]);
  expect(missingBothInOne).toEqual([]);
  expect(isolatedNegation.map((document) => document.username)).toEqual(["alice"]);
  expect(otherClientNegation).toEqual([]);
});

test("organization paths and responsibility targets use the same public level and distance facts", async () => {
  const byPath = await search(
    "alpha",
    withinEmployment(
      and(
        within("organization.path", is("code", "root")),
        within("organization.path", and(is("code", "root"), is("level", 1), is("distanceToTarget", 1))),
        within(
          "responsibilities",
          and(
            is("type.code", "head"),
            within("targetOrganization.path", is("code", "target")),
            within("targetOrganization.path", and(is("code", "target"), is("level", 2), is("distanceToTarget", 0))),
          ),
        ),
      ),
    ),
  );
  const outsidePath = await search("alpha", withinEmployment(within("organization.path", is("distanceToTarget", 99))));

  expect(byPath.map((document) => document.username)).toEqual(["alice"]);
  expect(byPath[0]?.employments[0]?.responsibilities).toEqual([targetResponsibility]);
  expect(outsidePath).toEqual([]);
});

test("null predicates remain two-valued and Client or filter strings cannot change SQL meaning", async () => {
  const equalsMissingMobile = is("mobile", "13800000000");
  const positive = await search("alpha", equalsMissingMobile);
  const negative = await search("alpha", not(equalsMissingMobile));
  const injectedClient = await search(
    "alpha' OR TRUE --",
    withinEmployment(predicate("roles", "containsAny", ["alpha.secret"])),
  );
  const injectedValue = await search("alpha", is("username", "alice' OR TRUE --"));

  expect(positive).toEqual([]);
  expect(negative.map((document) => document.username)).toEqual(["alice"]);
  expect(injectedClient).toEqual([]);
  expect(injectedValue).toEqual([]);
});

async function insertDocument(userId: number, document: StoredUserDocument) {
  await createUserDocumentRowRepository(harness.db).upsert({
    userId,
    document,
    subjectIdentifier: document.subjectIdentifier,
    schemaVersion: USER_DOCUMENT_SCHEMA_VERSION,
    sourceVersion: "1",
    publishedAt: new Date(),
  });
}

async function search(clientCode: string, filter: unknown) {
  const service = createUserDocumentSearchService({
    documentRepository: createUserDocumentSearchRepository(harness.db),
  });
  const { items } = await service.searchDocuments(
    {
      filter,
      select: ["subjectIdentifier", "username", "name", "status", "userType", "mobile", "wxId", "employments"],
    },
    clientCode,
  );
  return items as ReturnType<typeof projectUserDocument>[];
}

function organization(code: string) {
  return {
    code,
    name: code,
    type: OrganizationType.Department,
    path: [
      { code: "root", name: "Root", type: OrganizationType.Department, level: 1, distanceToTarget: 1 },
      { code, name: code, type: OrganizationType.Department, level: 2, distanceToTarget: 0 },
    ],
  };
}

const targetResponsibility = {
  type: { code: OrganizationResponsibilityTypeCode.Head, name: "负责人" },
  targetOrganization: organization("target"),
};

const alice: StoredUserDocument = {
  subjectIdentifier: "5ee46272-9123-4ec3-9d8d-8a7a6ac7f888",
  username: "alice",
  name: "Alice",
  mobile: null,
  wxId: null,
  userType: UserType.Formal,
  status: UserStatus.Pause,
  employments: [
    {
      isPrimary: true,
      organization: organization("north"),
      position: { code: "lead", name: "Lead" },
      responsibilities: [targetResponsibility],
      clientRoles: { "c:alpha": ["beta.owned"], "c:beta": ["alpha.secret"] },
      globalRoles: [],
    },
    {
      isPrimary: false,
      organization: organization("south"),
      position: { code: "staff", name: "Staff" },
      responsibilities: [],
      clientRoles: { "c:alpha": ["operator"], "c:beta": ["beta.secret"] },
      globalRoles: [],
    },
    {
      isPrimary: false,
      organization: organization("west"),
      position: { code: "guest", name: "Guest" },
      responsibilities: [],
      clientRoles: {},
      globalRoles: [],
    },
  ],
};
