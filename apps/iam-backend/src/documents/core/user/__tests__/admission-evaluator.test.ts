import { expect, test } from "bun:test";
import { OrganizationLevel, OrganizationType, UserStatus, UserType } from "@iam/contracts-core";
import { parseUserDocumentFilter } from "@iam/contracts-core/document-filter";
import { evaluateUserDocumentAdmission } from "../../testing/admission-evaluator";
import type { PublishedUserDocument } from "../document";
import { and, is, not, predicate, within, withinEmployment } from "./filter-fixture";

const subjectIdentifier = "5ee46272-9123-4ec3-9d8d-8a7a6ac7f888";
const root = { code: "root", name: "Root", type: OrganizationType.Department };
const employment = {
  isPrimary: true,
  organization: { ...root, path: [{ ...root, level: OrganizationLevel.One, distanceToTarget: 0 }] },
  position: { code: "manager", name: "Manager" },
  responsibilities: [],
  clientRoles: { "c:alpha": ["read"], "c:beta": ["write"] },
  globalRoles: ["global:staff"],
};
const publication = {
  userId: 1,
  subjectIdentifier,
  sourceVersion: "1",
  publishedAt: new Date(0),
  schemaVersion: 2,
  document: {
    subjectIdentifier,
    username: "alice",
    name: "Alice",
    mobile: null,
    wxId: null,
    userType: UserType.Formal,
    status: UserStatus.Enable,
    employments: [
      employment,
      { ...employment, isPrimary: false, clientRoles: { "c:alpha": ["write"] }, globalRoles: [] },
    ],
  },
} satisfies PublishedUserDocument;

function evaluate(filter: unknown, clientCode = "alpha", source: unknown = publication) {
  return evaluateUserDocumentAdmission({ clientCode, subjectIdentifier, filter }, source);
}

test("admission sees global and authenticated client roles only on the matching employment", () => {
  const filter = parseUserDocumentFilter(
    withinEmployment(
      and(
        is("isPrimary", true),
        within("organization.path", is("code", "root")),
        predicate("roles", "containsAll", ["read", "global:staff"]),
      ),
    ),
  );
  expect(evaluate(filter)).toBe("match");
  expect(evaluate(filter, "beta")).toBe("no-match");
  expect(evaluate(withinEmployment(predicate("roles", "containsAny", ["global:staff"])), "other")).toBe("match");
  const primaryWriter = withinEmployment(and(is("isPrimary", true), predicate("roles", "containsAny", ["write"])));
  expect(evaluate(primaryWriter)).toBe("no-match");
  expect(evaluate(primaryWriter, "beta")).toBe("match");
  expect(evaluate(not(is("mobile", "123")))).toBe("match");
});

test("subject lookup accepts UUID case variants while filter equality uses the canonical value", () => {
  const upper = subjectIdentifier.toUpperCase();
  expect(
    evaluateUserDocumentAdmission(
      {
        filter: is("subjectIdentifier", subjectIdentifier),
        clientCode: "alpha",
        subjectIdentifier: upper,
      },
      publication,
    ),
  ).toBe("match");
  expect(evaluate(is("subjectIdentifier", upper))).toBe("no-match");
  expect(evaluate(predicate("subjectIdentifier", "in", [upper, subjectIdentifier]))).toBe("match");
});

test("invalid rules, clients, identity and non-live publications fail closed even under negation", () => {
  const filter = not(is("username", "nobody"));
  expect(evaluate(filter)).toBe("match");
  expect(evaluate(not(is("customAttributes.secret", "x")))).toBe("unavailable");
  expect(evaluate(filter, "")).toBe("unavailable");
  for (const source of [
    null,
    { ...publication, document: null },
    { ...publication, schemaVersion: 1 },
    { ...publication, document: { ...publication.document, employments: [{ ...employment, globalRoles: ["read"] }] } },
    {
      ...publication,
      document: { ...publication.document, subjectIdentifier: "22222222-2222-4222-8222-222222222222" },
    },
  ])
    expect(evaluate(filter, "alpha", source)).toBe("unavailable");
  expect(
    evaluateUserDocumentAdmission(
      { filter, clientCode: "alpha", subjectIdentifier: "22222222-2222-4222-8222-222222222222" },
      publication,
    ),
  ).toBe("unavailable");
});
