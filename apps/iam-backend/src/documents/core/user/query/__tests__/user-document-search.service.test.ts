import { expect, mock, test } from "bun:test";
import { CommonErrorCode, UserStatus } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { and, withinEmployment as employment, is, not, or, predicate, within } from "../../__tests__/filter-fixture";
import { UserDocumentSearchRequestSchema } from "../../document-query";
import { createUserDocumentSearchRepository } from "../user-document-search.repository";
import { createUserDocumentSearchService } from "../user-document-search.service";

test("rejects an extremely deep filter without overflowing the public schema parser", () => {
  let filter: unknown = is("status", UserStatus.Enable);
  for (let depth = 0; depth < 10_000; depth++) filter = not(filter);

  const result = UserDocumentSearchRequestSchema.safeParse({ filter });

  expect(result.success).toBeFalse();
});

test("deduplicates membership values before applying the distinct value budget", () => {
  const scalarResult = UserDocumentSearchRequestSchema.safeParse({
    filter: predicate("status", "in", Array.from({ length: 101 }).fill(UserStatus.Enable)),
  });
  const arrayResult = UserDocumentSearchRequestSchema.safeParse({
    filter: employment(predicate("roles", "containsAll", Array.from({ length: 101 }).fill("role-effective"))),
  });

  expect<unknown>(scalarResult.success && scalarResult.data.filter).toEqual(
    predicate("status", "in", [UserStatus.Enable]),
  );
  expect<unknown>(arrayResult.success && arrayResult.data.filter).toEqual(
    employment(predicate("roles", "containsAll", ["role-effective"])),
  );
});

test("maps repository failures to the stable sanitized unavailable error", async () => {
  const service = createUserDocumentSearchService({
    documentRepository: {
      searchCurrentDocuments: mock(async () => {
        throw new Error("postgresql://user:secret@database/internal-detail");
      }),
    },
  });

  const error = await service
    .searchDocuments(
      {
        filter: is("status", UserStatus.Enable),
      },
      "internal",
    )
    .catch((error) => error);

  expect(error).toMatchObject({
    name: "UserDocumentSearchUnavailableError",
    code: DirectoryErrorCode.UserSearchUnavailable,
    httpStatus: 503,
    message: "用户搜索暂时不可用",
  });
  expect(error).not.toHaveProperty("cause");
  expect(JSON.stringify(error)).not.toContain("secret");
});

function nestedNot(depth: number): unknown {
  if (depth === 1) {
    return is("username", "alice");
  }
  return not(nestedNot(depth - 1));
}

const alice = is("username", "alice");
const childPredicates = and(...Array.from({ length: 17 }, () => alice));
const nodePredicates = and(...Array.from({ length: 4 }, () => and(...Array.from({ length: 15 }, () => alice))));

test.each([
  ["missing request", undefined],
  ["null request", null],
  ["null filter", { filter: null }],
  ["unsupported limit", { filter: alice, limit: 1 }],
  ["legacy all", { filter: { all: [] } }],
  ["legacy any", { filter: { any: [] } }],
  ["legacy nested", { filter: { nested: "user", where: alice } }],
  ...(
    [
      ["empty and", and()],
      ["empty or", or()],
      ["internal user ID", is("id", 1)],
      ["wrong scalar operator", predicate("username", "contains", "alice")],
      ["nonstring username", is("username", 123)],
      ["string status", is("status", "1")],
      ["null mobile", is("mobile", null)],
      ["empty in", predicate("userType", "in", [])],
      ["unknown predicate key", { ...is("name", "Alice"), unexpected: true }],
      ["empty predicate", {}],
      ["depth budget", nestedNot(9)],
      ["child budget", childPredicates],
      ["node budget", nodePredicates],
      [
        "distinct values budget",
        predicate(
          "username",
          "in",
          Array.from({ length: 51 }, (_, i) => `user-${i}`),
        ),
      ],
      ["string budget", is("username", "u".repeat(129))],
      ["raw values budget", predicate("username", "in", Array.from({ length: 501 }).fill("alice"))],
      ["role in", employment(predicate("roles", "in", ["role-effective"]))],
      ["retired privileges", employment(is("privileges", "profile:read"))],
      ["empty role array", employment(predicate("roles", "containsAny", []))],
      ["nonstring roles", employment(predicate("roles", "containsAll", [123]))],
      ["array operator on boolean", employment(predicate("isPrimary", "containsAny", [true]))],
      ["username in employment scope", employment(alice)],
      ["internal organization ID", employment(is("organization.id", 20))],
      ["ancestor codes", employment(predicate("organization.ancestorCodes", "containsAny", ["org-root"]))],
      ["ancestor depths", employment(predicate("organization.ancestorDepths", "containsAny", [1]))],
      ["ancestor keys", employment(predicate("organization.ancestorKeys", "containsAny", ["org-root#1"]))],
      ["company codes", employment(predicate("organization.companyCodes", "containsAny", ["org-root"]))],
      ["subtree operator on position", employment(predicate("position", "withinSubtreeOf", "position-effective"))],
      ["internal responsibility ID", employment(within("responsibilities", is("id", 1)))],
      ["internal target organization ID", employment(within("responsibilities", is("targetOrganization.id", 31)))],
      [
        "target ancestor codes",
        employment(
          within("responsibilities", predicate("targetOrganization.ancestorCodes", "containsAny", ["target-root"])),
        ),
      ],
    ] as const
  ).map(([label, filter]) => [label, { filter }] as const),
] as const)("rejects %s before reading profiles", async (_, request) => {
  const { query, select } = createValidationQuery();
  const error = await query.searchDocuments(request, "internal").catch((error) => error);
  expect(error).toMatchObject({
    code: CommonErrorCode.ValidationFailed,
    httpStatus: 422,
    name: "UserDocumentFilterValidationError",
  });
  expect(select).not.toHaveBeenCalled();
});

function createValidationQuery() {
  const select = mock(() => {
    throw new Error("Invalid filters must fail before reading profiles");
  });
  const query = createUserDocumentSearchService({
    documentRepository: createUserDocumentSearchRepository({ select } as never),
  });
  return { query, select };
}

test("reuses whole employment subtrees and the single nonempty role array", async () => {
  const position = { code: "position", name: "Position" };
  const organization = { code: "org", name: "Organization", path: [] };
  const publicEmployments = [{ isPrimary: true, organization, position, responsibilities: [] }];
  const globalRoles = [["global:reader"]];
  const query = createUserDocumentSearchService({
    documentRepository: {
      searchCurrentDocuments: async () => ({
        rows: [
          {
            userId: 1,
            searchVisible: true,
            publicEmployments,
            globalRoles,
            clientRoleSlots: null,
            clientRoleBucketExists: false,
            clientRoleBucketType: null,
            customAttributes: null,
            attributesPresent: false,
          },
        ],
        total: 1,
      }),
    },
  });

  const publicOnly = await query.searchDocuments(
    {
      select: [
        "employments.isPrimary",
        "employments.organization",
        "employments.position",
        "employments.responsibilities",
      ],
    },
    "client",
  );
  expect(publicOnly.items[0]?.employments).toBe(publicEmployments);

  const withRoles = await query.searchDocuments({ select: ["employments", "employments.position.code"] }, "client");
  expect(withRoles.items[0]?.employments?.[0]?.organization).toBe(organization);
  expect(withRoles.items[0]?.employments?.[0]?.position).toBe(position);
  expect(withRoles.items[0]?.employments?.[0]?.roles).toBe(globalRoles[0]);

  const attributes = await query.searchDocuments({ select: ["customAttributes"] }, "client");
  expect(attributes.items).toEqual([{}]);
});
