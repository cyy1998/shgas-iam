import { expect, test } from "bun:test";
import {
  calculateHrAdministrationScope,
  hrCarrierOrganizationIds,
  preloadedHrCarrierOrganizationIds,
  type ScopeRow,
} from "../internal/hr-administration-scope.policy";

test("only HR roles from the configured admin clients grant a carrier", () => {
  const role = { roleCode: "iam:hr-admin", clientCode: "admin" };
  const employments = [
    { organizationId: 22, roles: [role] },
    { organizationId: 11, roles: [role] },
    { organizationId: 22, roles: [role] },
    {
      organizationId: 33,
      roles: [
        { ...role, clientCode: null },
        { ...role, clientCode: "other" },
        { ...role, roleCode: "iam:other" },
      ],
    },
  ];
  expect(preloadedHrCarrierOrganizationIds(employments, new Set(["admin"]))).toEqual([11, 22]);
  expect(preloadedHrCarrierOrganizationIds(employments, new Set())).toEqual([]);
  expect(
    hrCarrierOrganizationIds([
      { organizationId: 11, roles: [{ roleCode: "iam:hr-admin" }] },
      { organizationId: 33, roles: [{ roleCode: "iam:other" }] },
    ]),
  ).toEqual([11]);
});

function chain(carrierOrganizationId: number, root: number): ScopeRow[] {
  return [
    { kind: "root", carrierOrganizationId, organizationId: root },
    { kind: "self", carrierOrganizationId, organizationId: carrierOrganizationId },
    { kind: "scope", carrierOrganizationId: null, organizationId: root },
    { kind: "scope", carrierOrganizationId: null, organizationId: carrierOrganizationId },
  ];
}

test("scope is the sorted union of complete subtrees, including shared roots and siblings", () => {
  expect(
    calculateHrAdministrationScope(
      [21, 12, 11],
      [
        ...chain(12, 10),
        ...chain(21, 20),
        ...chain(11, 10),
        { kind: "scope", carrierOrganizationId: null, organizationId: 13 },
      ],
    ),
  ).toEqual({ rootOrganizationIds: [10, 20], organizationIds: [10, 11, 12, 13, 20, 21] });
});

test("one incomplete or ambiguous carrier invalidates the entire scope", () => {
  const rows = chain(11, 10);
  expect(calculateHrAdministrationScope([], rows)).toBeNull();
  for (const missing of rows) {
    expect(
      calculateHrAdministrationScope([11, 21], [...rows.filter((row) => row !== missing), ...chain(21, 20)]),
    ).toBeNull();
  }
  expect(calculateHrAdministrationScope([11], [...rows, ...chain(11, 20)])).toBeNull();
});
