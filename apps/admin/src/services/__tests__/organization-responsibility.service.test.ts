import {
  createOrganizationResponsibilityAssignment,
  endOrganizationResponsibilityAssignment,
  OrganizationResponsibilityMutationError,
  OrganizationResponsibilityMutationErrorKind,
  pauseOrganizationResponsibilityAssignment,
  resumeOrganizationResponsibilityAssignment,
} from "@admin/services/organization-responsibility";
import { CommonErrorCode, OrganizationResponsibilityTypeCode } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  create: vi.fn(),
  end: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
}));

vi.mock("@admin/lib/api-client", () => ({
  apiClient: {
    admin: {
      organizationResponsibility: {
        createAssignment: { mutate: api.create },
        endAssignment: { mutate: api.end },
        pauseAssignment: { mutate: api.pause },
        resumeAssignment: { mutate: api.resume },
      },
    },
  },
}));

describe("Organization Responsibility mutation service", () => {
  beforeEach(() => vi.clearAllMocks());

  it("preserves the created resource inside the unified result", async () => {
    const outcome = { changed: true, result: { id: 31 } };
    api.create.mockResolvedValueOnce(outcome);

    const result = await createOrganizationResponsibilityAssignment({
      orgCode: "FIN",
      typeCode: OrganizationResponsibilityTypeCode.Head,
      employmentId: 42,
    });

    expect(result).toEqual(outcome);
  });

  it.each([
    [pauseOrganizationResponsibilityAssignment, api.pause],
    [resumeOrganizationResponsibilityAssignment, api.resume],
    [endOrganizationResponsibilityAssignment, api.end],
  ])("preserves changed and no-op lifecycle results without replay", async (mutate, mock) => {
    for (const changed of [true, false]) {
      mock.mockResolvedValueOnce({ changed, result: null });
      const outcome = await mutate({ id: 31 });
      expect(outcome).toEqual({ changed, result: null });
    }
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it.each([
    [CommonErrorCode.ValidationFailed, OrganizationResponsibilityMutationErrorKind.Validation],
    [
      DirectoryErrorCode.OrganizationResponsibilityAssignmentNotFound,
      OrganizationResponsibilityMutationErrorKind.NotFound,
    ],
    [DirectoryErrorCode.EmploymentNotFound, OrganizationResponsibilityMutationErrorKind.NotFound],
    [DirectoryErrorCode.OrganizationNotFound, OrganizationResponsibilityMutationErrorKind.NotFound],
    [
      DirectoryErrorCode.OrganizationResponsibilityHolderEmploymentUnavailable,
      OrganizationResponsibilityMutationErrorKind.HolderUnavailable,
    ],
    [
      DirectoryErrorCode.OrganizationResponsibilityTargetOrganizationUnavailable,
      OrganizationResponsibilityMutationErrorKind.TargetUnavailable,
    ],
    [
      DirectoryErrorCode.OrganizationResponsibilityAssignmentNotOpen,
      OrganizationResponsibilityMutationErrorKind.NotOpen,
    ],
    [
      DirectoryErrorCode.OrganizationResponsibilityAssignmentDuplicateOpen,
      OrganizationResponsibilityMutationErrorKind.Duplicate,
    ],
    [
      DirectoryErrorCode.OrganizationResponsibilityAssignmentCardinalityConflict,
      OrganizationResponsibilityMutationErrorKind.Cardinality,
    ],
    [
      DirectoryErrorCode.OrganizationResponsibilityAssignmentUnmanageableConflict,
      OrganizationResponsibilityMutationErrorKind.Unmanageable,
    ],
    [CommonErrorCode.Forbidden, OrganizationResponsibilityMutationErrorKind.Forbidden],
    [CommonErrorCode.InternalError, OrganizationResponsibilityMutationErrorKind.Internal],
  ])("normalizes %s without exposing its transport message", async (serviceCode, kind) => {
    api.pause.mockRejectedValueOnce({
      message: "raw transport message must stay hidden",
      data: { serviceCode },
    });

    const error = await pauseOrganizationResponsibilityAssignment({
      id: 31,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OrganizationResponsibilityMutationError);
    expect(error).toMatchObject({ kind });
    expect((error as Error).message).not.toContain("raw transport");
    expect(api.pause).toHaveBeenCalledTimes(1);
  });

  it("classifies a transport failure as network and never replays the mutation", async () => {
    api.pause.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const error = await pauseOrganizationResponsibilityAssignment({
      id: 31,
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      kind: OrganizationResponsibilityMutationErrorKind.Network,
    });
    expect(api.pause).toHaveBeenCalledTimes(1);
  });
});
