import { expect, test } from "bun:test";
import {
  OrganizationReferenceSchema,
  OrganizationStatus,
  OrganizationType,
  UserStatus,
  UserType,
} from "@iam/contracts-core";
import { OrganizationDocumentSchema, UserDocumentSchema } from "../document";
import { findFilterIssue, UserDocumentFilterSchema } from "../document-filter";

test("user filters locate the distinct-value limit inside an employment without disclosing role names", () => {
  const result = UserDocumentFilterSchema.safeParse({
    exists: {
      path: "employments",
      where: {
        and: [
          { field: "isPrimary", op: "eq", value: false },
          { not: { field: "roles", op: "containsAll", value: Array.from({ length: 51 }, (_, i) => `role-${i}`) } },
        ],
      },
    },
  });
  if (result.success) throw new Error("Expected a filter validation error");
  expect(findFilterIssue(result.error.issues)).toEqual({
    path: ["exists", "where", "and", 1, "not", "value"],
    limit: "distinct",
  });
});

test("published organization references retain complete path coordinates and remove storage fields", () => {
  const organization = OrganizationReferenceSchema.parse({
    id: 31,
    code: "DEPT",
    name: "Department",
    type: OrganizationType.Department,
    path: [
      { id: 20, code: "ROOT", name: "Root", type: OrganizationType.Company, level: 1, distanceToTarget: 1 },
      { id: 31, code: "DEPT", name: "Department", type: OrganizationType.Department, level: 2, distanceToTarget: 0 },
    ],
  });
  expect(organization).toEqual({
    code: "DEPT",
    name: "Department",
    type: OrganizationType.Department,
    path: [
      { code: "ROOT", name: "Root", type: OrganizationType.Company, level: 1, distanceToTarget: 1 },
      { code: "DEPT", name: "Department", type: OrganizationType.Department, level: 2, distanceToTarget: 0 },
    ],
  });
});

test("public user documents expose an explicit field set, including null contact values", () => {
  const result = UserDocumentSchema.parse({
    userId: 42,
    id: 42,
    subjectIdentifier: "11111111-1111-4111-8111-111111111111",
    username: "alice",
    name: "Alice",
    mobile: null,
    wxId: null,
    userType: UserType.Formal,
    status: UserStatus.Disable,
    password: "private",
    futureStorageField: "private",
    employments: [],
  });
  expect(result).toEqual({
    subjectIdentifier: "11111111-1111-4111-8111-111111111111",
    username: "alice",
    name: "Alice",
    mobile: null,
    wxId: null,
    userType: UserType.Formal,
    status: UserStatus.Disable,
    employments: [],
  });
});

test("organization references reject incomplete or inconsistent path coordinates", () => {
  const reference = {
    code: "DEPT",
    name: "Department",
    type: OrganizationType.Department,
    path: [{ code: "DEPT", name: "Department", type: OrganizationType.Department, level: 2, distanceToTarget: 0 }],
  };
  expect(OrganizationReferenceSchema.safeParse(reference).success).toBe(false);
  expect(
    OrganizationReferenceSchema.safeParse({
      ...reference,
      path: [{ ...reference.path[0], level: 1, distanceToTarget: 1 }],
    }).success,
  ).toBe(false);
});

test("organization document fields live at the root and retain level and path integrity", () => {
  const input = {
    code: "ROOT",
    name: "Root",
    type: OrganizationType.Company,
    path: [{ code: "ROOT", name: "Root", type: OrganizationType.Company, level: 1, distanceToTarget: 0 }],
    level: 1,
    status: OrganizationStatus.Enable,
    isVirtual: false,
    isEntity: true,
  };
  expect(OrganizationDocumentSchema.parse(input)).toEqual(input);
  expect(OrganizationDocumentSchema.safeParse({ ...input, level: 2 }).success).toBe(false);
  expect(OrganizationDocumentSchema.safeParse({ ...input, path: [] }).success).toBe(false);
  expect(OrganizationDocumentSchema.safeParse({ organization: input }).success).toBe(false);
});

test("user documents reject basic fields supplied only through the removed user wrapper", () => {
  expect(
    UserDocumentSchema.safeParse({
      user: {
        subjectIdentifier: "11111111-1111-4111-8111-111111111111",
        username: "alice",
        name: "Alice",
        mobile: null,
        wxId: null,
        userType: UserType.Formal,
        status: UserStatus.Enable,
      },
      employments: [],
    }).success,
  ).toBe(false);
});
