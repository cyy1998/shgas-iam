import { describe, expect, test } from "bun:test";
import {
  assertOrganizationResponsibilityAssignmentResumeAvailable,
  assertOrganizationResponsibilityAssignmentSlotAvailable,
  getOrganizationResponsibilityOpenCardinalityViolation,
  getOrganizationResponsibilityParentLifecycleViolation,
  OrganizationResponsibilityAssignmentCardinalityConflictError,
  OrganizationResponsibilityAssignmentDuplicateOpenError,
  OrganizationResponsibilityAssignmentNotOpenError,
  OrganizationResponsibilityHolderEmploymentUnavailableError,
  OrganizationResponsibilityTargetOrganizationUnavailableError,
  resolveOrganizationResponsibilityAssignmentTransition,
} from "@backend/directory/domain/organization-responsibility";
import {
  OrganizationResponsibilityAssignmentCardinality as Cardinality,
  EmploymentStatus,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationStatus,
} from "@iam/contracts-core";

describe("Organization Responsibility Assignment cardinality policy", () => {
  test("classifies an occupied single slot by holder identity", () => {
    expect(() =>
      assertOrganizationResponsibilityAssignmentSlotAvailable({
        assignmentCardinality: Cardinality.Single,
        employmentId: 10,
        existing: { id: 1, employmentId: 20 },
      }),
    ).toThrow(OrganizationResponsibilityAssignmentCardinalityConflictError);

    expect(() =>
      assertOrganizationResponsibilityAssignmentSlotAvailable({
        assignmentCardinality: Cardinality.Single,
        employmentId: 10,
        existing: { id: 1, employmentId: 10 },
      }),
    ).toThrow(OrganizationResponsibilityAssignmentDuplicateOpenError);
  });

  test("classifies an occupied multiple slot as a duplicate", () => {
    expect(() =>
      assertOrganizationResponsibilityAssignmentSlotAvailable({
        assignmentCardinality: Cardinality.Multiple,
        employmentId: 10,
        existing: { id: 1, employmentId: 10 },
      }),
    ).toThrow(OrganizationResponsibilityAssignmentDuplicateOpenError);
  });

  test("reports invalid Open cardinality without persistence knowledge", () => {
    expect(
      getOrganizationResponsibilityOpenCardinalityViolation([
        {
          id: 1,
          typeCode: "lead",
          assignmentCardinality: Cardinality.Single,
          employmentId: 10,
        },
        {
          id: 2,
          typeCode: "lead",
          assignmentCardinality: Cardinality.Single,
          employmentId: 20,
        },
      ]),
    ).toBe("single-cardinality-violated");
    expect(
      getOrganizationResponsibilityOpenCardinalityViolation([
        {
          id: 1,
          typeCode: "verifier",
          assignmentCardinality: Cardinality.Multiple,
          employmentId: 10,
        },
        {
          id: 2,
          typeCode: "verifier",
          assignmentCardinality: Cardinality.Multiple,
          employmentId: 10,
        },
      ]),
    ).toBe("duplicate-holder");
    expect(
      getOrganizationResponsibilityOpenCardinalityViolation([
        {
          id: 1,
          typeCode: "verifier",
          assignmentCardinality: Cardinality.Multiple,
          employmentId: null,
        },
      ]),
    ).toBe("missing-employment");
  });

  test("independently counts each type even when a holder has several types", () => {
    expect(
      getOrganizationResponsibilityOpenCardinalityViolation([
        { id: 1, typeCode: "lead", assignmentCardinality: Cardinality.Single, employmentId: 10 },
        { id: 2, typeCode: "owner", assignmentCardinality: Cardinality.Single, employmentId: 10 },
        { id: 3, typeCode: "reviewer", assignmentCardinality: Cardinality.Multiple, employmentId: 10 },
        { id: 4, typeCode: "verifier", assignmentCardinality: Cardinality.Multiple, employmentId: 10 },
        { id: 5, typeCode: "verifier", assignmentCardinality: Cardinality.Multiple, employmentId: 20 },
      ]),
    ).toBeNull();
  });

  test("reports parent lifecycle drift only for Open Assignments", () => {
    expect(
      getOrganizationResponsibilityParentLifecycleViolation({
        assignmentStatus: OrganizationResponsibilityAssignmentStatus.Enable,
        holderEmploymentStatus: EmploymentStatus.Pause,
        targetOrganizationStatus: OrganizationStatus.Enable,
      }),
    ).toBe("enabled-assignment-without-enabled-employment");
    expect(
      getOrganizationResponsibilityParentLifecycleViolation({
        assignmentStatus: OrganizationResponsibilityAssignmentStatus.Pause,
        holderEmploymentStatus: EmploymentStatus.Disable,
        targetOrganizationStatus: OrganizationStatus.Enable,
      }),
    ).toBe("open-assignment-with-ended-employment");
    expect(
      getOrganizationResponsibilityParentLifecycleViolation({
        assignmentStatus: OrganizationResponsibilityAssignmentStatus.Pause,
        holderEmploymentStatus: EmploymentStatus.Pause,
        targetOrganizationStatus: OrganizationStatus.Pause,
      }),
    ).toBe("open-assignment-without-enabled-target");
    expect(
      getOrganizationResponsibilityParentLifecycleViolation({
        assignmentStatus: OrganizationResponsibilityAssignmentStatus.Pause,
        holderEmploymentStatus: EmploymentStatus.Pause,
        targetOrganizationStatus: OrganizationStatus.Enable,
      }),
    ).toBeNull();
    expect(
      getOrganizationResponsibilityParentLifecycleViolation({
        assignmentStatus: OrganizationResponsibilityAssignmentStatus.Disable,
        holderEmploymentStatus: EmploymentStatus.Disable,
        targetOrganizationStatus: OrganizationStatus.Disable,
      }),
    ).toBeNull();
  });
});

describe("Organization Responsibility Assignment lifecycle policy", () => {
  test("requires an enabled holder and target before Resume", () => {
    expect(() =>
      assertOrganizationResponsibilityAssignmentResumeAvailable({
        holderEmployment: {
          status: EmploymentStatus.Pause,
          isDelete: false,
        },
        targetOrganization: {
          status: OrganizationStatus.Enable,
          isDelete: false,
        },
      }),
    ).toThrow(OrganizationResponsibilityHolderEmploymentUnavailableError);
    expect(() =>
      assertOrganizationResponsibilityAssignmentResumeAvailable({
        holderEmployment: {
          status: EmploymentStatus.Enable,
          isDelete: false,
        },
        targetOrganization: {
          status: OrganizationStatus.Pause,
          isDelete: false,
        },
      }),
    ).toThrow(OrganizationResponsibilityTargetOrganizationUnavailableError);
    expect(() =>
      assertOrganizationResponsibilityAssignmentResumeAvailable({
        holderEmployment: {
          status: EmploymentStatus.Enable,
          isDelete: false,
        },
        targetOrganization: {
          status: OrganizationStatus.Enable,
          isDelete: false,
        },
      }),
    ).not.toThrow();
  });

  test("plans only the requested Open lifecycle transition", () => {
    expect(
      resolveOrganizationResponsibilityAssignmentTransition({
        command: "pause",
        status: OrganizationResponsibilityAssignmentStatus.Enable,
      }),
    ).toEqual({
      changed: true,
      fromStatus: OrganizationResponsibilityAssignmentStatus.Enable,
      toStatus: OrganizationResponsibilityAssignmentStatus.Pause,
    });
    expect(
      resolveOrganizationResponsibilityAssignmentTransition({
        command: "resume",
        status: OrganizationResponsibilityAssignmentStatus.Pause,
      }),
    ).toEqual({
      changed: true,
      fromStatus: OrganizationResponsibilityAssignmentStatus.Pause,
      toStatus: OrganizationResponsibilityAssignmentStatus.Enable,
    });
    expect(
      resolveOrganizationResponsibilityAssignmentTransition({
        command: "end",
        status: OrganizationResponsibilityAssignmentStatus.Pause,
      }),
    ).toEqual({
      changed: true,
      fromStatus: OrganizationResponsibilityAssignmentStatus.Pause,
      toStatus: OrganizationResponsibilityAssignmentStatus.Disable,
    });
  });

  test("treats the requested target state as an idempotent no-op", () => {
    expect(
      resolveOrganizationResponsibilityAssignmentTransition({
        command: "pause",
        status: OrganizationResponsibilityAssignmentStatus.Pause,
      }),
    ).toEqual({ changed: false });
    expect(
      resolveOrganizationResponsibilityAssignmentTransition({
        command: "resume",
        status: OrganizationResponsibilityAssignmentStatus.Enable,
      }),
    ).toEqual({ changed: false });
    expect(
      resolveOrganizationResponsibilityAssignmentTransition({
        command: "end",
        status: OrganizationResponsibilityAssignmentStatus.Disable,
      }),
    ).toEqual({ changed: false });
  });

  test("rejects Pause or Resume after an Assignment has ended", () => {
    expect(() =>
      resolveOrganizationResponsibilityAssignmentTransition({
        command: "pause",
        status: OrganizationResponsibilityAssignmentStatus.Disable,
      }),
    ).toThrow(OrganizationResponsibilityAssignmentNotOpenError);
    expect(() =>
      resolveOrganizationResponsibilityAssignmentTransition({
        command: "resume",
        status: OrganizationResponsibilityAssignmentStatus.Disable,
      }),
    ).toThrow(OrganizationResponsibilityAssignmentNotOpenError);
  });
});
