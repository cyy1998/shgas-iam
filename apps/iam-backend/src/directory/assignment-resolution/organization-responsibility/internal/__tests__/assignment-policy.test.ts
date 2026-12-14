import { expect, test } from "bun:test";
import {
  OrganizationResponsibilityAssignmentCardinality as Cardinality,
  EmploymentStatus,
  OrganizationStatus,
  OrganizationResponsibilityAssignmentStatus as Status,
} from "@iam/contracts-core";
import { OrganizationResponsibilityIntegrityError } from "../../errors";
import { type AssignmentRow, assertAssignmentIntegrity, assertCardinality, isEffective } from "../assignment-policy";

const at = new Date(100);
const assignment = {
  assignmentId: 1,
  employmentId: 2,
  typeCode: "head",
  targetOrganizationId: 3,
  assignmentStatus: Status.Enable,
  openCardinality: Cardinality.Single,
  typeCardinality: Cardinality.Single,
  typeEnabled: true,
  assignmentStartTime: at,
  assignmentEndTime: null,
  holderEmploymentId: 2,
  holderEmploymentStatus: EmploymentStatus.Enable,
  holderEmploymentIsDelete: false,
  targetOrganizationRecordId: 3,
  targetOrganizationStatus: OrganizationStatus.Enable,
  targetOrganizationIsDelete: false,
} satisfies AssignmentRow;

test("an enabled responsibility takes effect at the start, while a pause retains the open slot", () => {
  assertAssignmentIntegrity(assignment, at);
  expect(isEffective(assignment, at)).toBe(true);
  const paused = { ...assignment, assignmentStatus: Status.Pause };
  assertAssignmentIntegrity(paused, at);
  expect(isEffective(paused, at)).toBe(false);
  expect(() => assertCardinality([paused, { ...assignment, assignmentId: 4, employmentId: 5 }])).toThrow(
    OrganizationResponsibilityIntegrityError,
  );
  assertCardinality([paused, { ...assignment, assignmentId: 4, targetOrganizationId: 6 }]);
});

test("invalid open assignments fail closed before resolving any holder", () => {
  for (const invalid of [
    { holderEmploymentStatus: EmploymentStatus.Pause },
    { targetOrganizationIsDelete: true },
    { assignmentStartTime: new Date(101) },
    { assignmentEndTime: at },
    { typeEnabled: false },
  ])
    expect(() => assertAssignmentIntegrity({ ...assignment, ...invalid }, at)).toThrow(
      OrganizationResponsibilityIntegrityError,
    );
});
