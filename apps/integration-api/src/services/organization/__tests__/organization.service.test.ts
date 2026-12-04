import { describe, expect, mock, test } from "bun:test";
import { OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts";
import { captureRejection } from "@iam/test-support/assertions";
import { createOrganizationService } from "@integration-api/services/organization/organization.service";

const now = new Date("2026-01-01T00:00:00.000Z");

function organization() {
  return {
    id: 1,
    orgCode: "ORG",
    orgName: "Organization",
    parentId: -1,
    businessParentId: -1,
    path: "/1",
    level: OrganizationLevel.One,
    orgType: OrganizationType.Department,
    orderNum: 0,
    isVirtual: false,
    isEntity: true,
    status: OrganizationStatus.Enable,
    isDelete: false,
    createTime: now,
    updateTime: now,
    parent: null,
    children: [],
  };
}

function createService(repositoryResult: ReturnType<typeof organization> | null = organization()) {
  const deps = {
    organizationRepository: {
      getOrganizationByCode: mock(async () => repositoryResult),
    },
    uow: {
      transaction: mock(async () => undefined),
    },
  };

  return {
    deps,
    service: createOrganizationService(deps as never),
  };
}

describe("createOrganizationService", () => {
  test("returns null when finding a missing organization by code", async () => {
    const { deps, service } = createService(null);

    expect(await service.findOrganizationByCode("MISSING")).toBeNull();
    expect(deps.organizationRepository.getOrganizationByCode).toHaveBeenCalledWith("MISSING");
  });

  test("keeps getOrganizationByCode not found behavior", async () => {
    const { service } = createService(null);

    expect(await captureRejection(service.getOrganizationByCode("MISSING"))).toMatchObject({
      message: expect.stringContaining("组织不存在"),
    });
  });

  test("records an organization change when updating an organization", async () => {
    const userDocumentInvalidation = {
      recordChanges: mock(async () => undefined),
    };
    const organizationRepository = {
      getAnyOrganizationByCode: mock(async () => null),
      getOrganizationByCode: mock(async () => null),
      getOrganizationByCodeForAdmin: mock(async () => organization()),
      updateOrganizationByCode: mock(async () => organization()),
    };
    const service = createOrganizationService({
      organizationRepository: {
        getOrganizationByCode: mock(async () => organization()),
      },
      uow: {
        transaction: mock(
          async (callback: any) =>
            await callback({
              organizationRepository,
              userDocumentInvalidation,
              organizationDocumentInvalidation: { recordChanges: async () => undefined },
            }),
        ),
      },
    } as never);

    expect(await service.updateOrganization("ORG", { orgName: "New Organization" })).toBe(true);

    expect(userDocumentInvalidation.recordChanges).toHaveBeenCalledWith([{ kind: "organization", organizationId: 1 }]);
  });
});
