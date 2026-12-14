import {
  OrganizationResponsibilityMutationError,
  OrganizationResponsibilityMutationErrorKind,
} from "@admin/domain/organization-responsibility";
import {
  createOrganizationResponsibilityAssignment,
  createOrganizationResponsibilityType,
  endOrganizationResponsibilityAssignment,
  isOrganizationResponsibilityAccessLostError,
  pauseOrganizationResponsibilityAssignment,
  resumeOrganizationResponsibilityAssignment,
  setOrganizationResponsibilityTypeEnabled,
  updateOrganizationResponsibilityType,
} from "@admin/services/organization-responsibility";
import { CommonErrorCode, OrganizationResponsibilityAssignmentCardinality } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  create: vi.fn(),
  createType: vi.fn(),
  updateType: vi.fn(),
  setTypeEnabled: vi.fn(),
  end: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
}));

vi.mock("@admin/lib/api-client", () => ({
  apiClient: {
    admin: {
      organizationResponsibility: {
        createAssignment: { mutate: api.create },
        createType: { mutate: api.createType },
        updateType: { mutate: api.updateType },
        setTypeEnabled: { mutate: api.setTypeEnabled },
        endAssignment: { mutate: api.end },
        pauseAssignment: { mutate: api.pause },
        resumeAssignment: { mutate: api.resume },
      },
    },
  },
}));

describe("Organization Responsibility detail access", () => {
  it.each([
    [401, true],
    [403, true],
    [404, true],
    [409, false],
    [500, false],
  ])("classifies tRPC HTTP status %i", (httpStatus, accessLost) => {
    const error = new TRPCClientError("Request failed", {
      result: { error: { message: "Request failed", code: -32000, data: { httpStatus } } },
    });

    expect(isOrganizationResponsibilityAccessLostError(error)).toBe(accessLost);
  });

  it("keeps network and unrelated errors distinct from lost access", () => {
    expect(isOrganizationResponsibilityAccessLostError(new TRPCClientError("Failed to fetch"))).toBe(false);
    expect(isOrganizationResponsibilityAccessLostError({ data: { httpStatus: 403 } })).toBe(false);
  });
});

describe("Organization Responsibility mutation service", () => {
  beforeEach(() => vi.clearAllMocks());

  it("preserves the created resource inside the unified result", async () => {
    const outcome = { changed: true, result: { id: 31 } };
    api.create.mockResolvedValueOnce(outcome);

    const result = await createOrganizationResponsibilityAssignment({
      orgCode: "FIN",
      typeCode: "head",
      employmentId: 42,
    });

    expect(result).toEqual(outcome);
  });

  it("forwards responsibility type commands and preserves their results", async () => {
    const code = "security_reviewer";
    const createInput = {
      code,
      name: "安全审查员",
      description: null,
      assignmentCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
      displayOrder: 0,
    };
    const created = { changed: true, result: { ...createInput, enabled: true } };
    const updated = { changed: true, result: null };
    const enabled = { changed: false, result: null };
    api.createType.mockResolvedValueOnce(created);
    api.updateType.mockResolvedValueOnce(updated);
    api.setTypeEnabled.mockResolvedValueOnce(enabled);

    expect(await createOrganizationResponsibilityType(createInput)).toEqual(created);
    expect(await updateOrganizationResponsibilityType({ code, patch: { name: "安全审核员" } })).toEqual(updated);
    expect(await setOrganizationResponsibilityTypeEnabled({ code, enabled: true })).toEqual(enabled);
    expect(api.createType).toHaveBeenCalledExactlyOnceWith(createInput);
    expect(api.updateType).toHaveBeenCalledExactlyOnceWith({ code, patch: { name: "安全审核员" } });
    expect(api.setTypeEnabled).toHaveBeenCalledExactlyOnceWith({ code, enabled: true });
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
      DirectoryErrorCode.OrganizationResponsibilityTypeNotFound,
      OrganizationResponsibilityMutationErrorKind.TypeUnavailable,
    ],
    [
      DirectoryErrorCode.OrganizationResponsibilityTypeUnavailable,
      OrganizationResponsibilityMutationErrorKind.TypeUnavailable,
    ],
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
