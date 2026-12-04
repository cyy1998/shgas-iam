import { beforeEach, describe, expect, mock, test } from "bun:test";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import type { DbClient } from "@backend/platform/db";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedOrgTree } from "@backend/platform/db/testing/seed";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createAdminApiRepositories } from "@backend/surfaces/admin/composition/repositories";
import { createAdminApiUnitOfWork } from "@backend/surfaces/admin/composition/tx";
import { createOrganizationService } from "@backend/surfaces/admin/services/organization/organization.service";
import { OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createTestAdminPolicy, seedHrActor } from "../support/admin-harness";

const getPg = useDrizzlePostgresTestHarness();
beforeEach(async () => {
  await seedOrganizationForest(getPg().db);
});

describe("HR Organization administration scope", () => {
  test("filters both roots before pagination and keeps search, selector, and detail inside a multi-root union", async () => {
    const service = createService();
    const authorization = await scopedAuthorization();

    const firstRootPage = await service.getOrganizationChildrenForAdmin(null, 1, 1, authorization);
    const secondRootPage = await service.getOrganizationChildrenForAdmin(null, 2, 1, authorization);
    const search = await service.searchOrganizationsForAdmin(
      {
        conditions: { fuzzyConditions: {}, exactConditions: {} },
        pageNum: 2,
        pageSize: 2,
      },
      authorization,
    );
    const selector = await service.getOrganizationSelectorNodesForAdmin(
      {
        pageSize: 50,
      },
      authorization,
    );
    const detail = await service.getOrganizationDetailByCodeForAdmin("ROOT-B", authorization);

    expect(firstRootPage).toMatchObject({
      result: [{ orgCode: "ROOT-A" }],
      total: 2,
      pages: 2,
    });
    expect(secondRootPage).toMatchObject({
      result: [{ orgCode: "ROOT-B" }],
      total: 2,
      pages: 2,
    });
    expect(search).toMatchObject({
      result: [{ orgCode: "A-BRANCH" }, { orgCode: "B-LEAF" }],
      total: 5,
      pageNum: 2,
      pages: 3,
    });
    expect(search.result.map((item) => item.orgCode)).not.toContain("OUTSIDE");
    expect(selector.map((item) => item.orgCode)).toEqual(["ROOT-A", "ROOT-B"]);
    expect(detail.orgCode).toBe("ROOT-B");

    const failure = await captureRejection(service.getOrganizationDetailByCodeForAdmin("OUTSIDE", authorization));
    expect(failure).toBeInstanceOf(OrganizationNotFoundError);
  });

  test("commits in-scope child creation and approved updates while out-of-scope mutations write nothing", async () => {
    const service = createService();
    const authorization = await scopedAuthorization();

    const created = await service.setOrganization(
      {
        orgCode: "A-NEW",
        orgName: "A New Child",
        orgType: OrganizationType.Department,
        parentCode: "ROOT-A",
        path: "",
        level: OrganizationLevel.One,
        status: OrganizationStatus.Enable,
      } as never,
      undefined,
      authorization,
    );
    expect(created).toMatchObject({ changed: true, result: { status: OrganizationStatus.Enable } });

    const createdRows = await getPg().db.query.organizations.findMany({
      columns: { id: true, orgName: true, parentId: true },
      where: { orgCode: "A-NEW" },
    });
    expect(createdRows).toHaveLength(1);
    expect(createdRows[0]).toMatchObject({ orgName: "A New Child", parentId: 10 });
    const closureRows = await getPg().db.query.organizationClosures.findMany({
      columns: { ancestorId: true, depth: true },
      where: { descendantId: createdRows[0]!.id },
    });
    expect(closureRows).toEqual([
      { ancestorId: 10, depth: 1 },
      { ancestorId: createdRows[0]!.id, depth: 0 },
    ]);

    const createProbeFailure = await captureRejection(
      service.setOrganization(
        {
          orgCode: "OUTSIDE",
          orgName: "Probe Existing Code",
          orgType: OrganizationType.Department,
          parentCode: "ROOT-A",
          path: "",
          level: OrganizationLevel.One,
          status: OrganizationStatus.Enable,
        } as never,
        undefined,
        authorization,
      ),
    );
    expect(createProbeFailure).toBeInstanceOf(OrganizationNotFoundError);
    const outsideAfterProbe = await getPg().db.query.organizations.findMany({
      columns: { orgName: true },
      where: { orgCode: "OUTSIDE" },
    });
    expect(outsideAfterProbe).toEqual([{ orgName: "Outside" }]);

    const updated = await service.updateOrganization(
      "A-LEAF",
      {
        orgName: "Renamed Leaf",
        orgType: OrganizationType.TempDepartment,
      },
      undefined,
      authorization,
    );
    expect(updated).toEqual({ changed: true, result: null });
    const renamedRows = await getPg().db.query.organizations.findMany({
      columns: { orgName: true, orgType: true },
      where: { orgCode: "A-LEAF" },
    });
    expect(renamedRows).toEqual([
      {
        orgName: "Renamed Leaf",
        orgType: OrganizationType.TempDepartment,
      },
    ]);

    const failure = await captureRejection(
      service.updateOrganization("OUTSIDE", { orgName: "Forbidden Rename" }, undefined, authorization),
    );
    expect(failure).toBeInstanceOf(OrganizationNotFoundError);
    const outsideRows = await getPg().db.query.organizations.findMany({
      columns: { orgName: true },
      where: { orgCode: "OUTSIDE", isDelete: false },
    });
    expect(outsideRows).toEqual([{ orgName: "Outside" }]);
  });

  test("preserves full-admin all-tree reads and root creation", async () => {
    const service = createService();

    const roots = await service.getOrganizationChildrenForAdmin(null, 1, 10);
    const search = await service.searchOrganizationsForAdmin({
      conditions: { fuzzyConditions: {}, exactConditions: {} },
      pageNum: 1,
      pageSize: 20,
    });
    const outsideDetail = await service.getOrganizationDetailByCodeForAdmin("OUTSIDE");
    const created = await service.setOrganization({
      orgCode: "NEW-ROOT",
      orgName: "New Root",
      orgType: OrganizationType.Company,
      parentCode: null,
      path: "",
      level: OrganizationLevel.One,
      status: OrganizationStatus.Enable,
    } as never);

    expect(roots).toMatchObject({ total: 3, pages: 1 });
    expect(roots.result.map((item) => item.orgCode)).toEqual(["ROOT-A", "ROOT-B", "OUTSIDE"]);
    expect(search.total).toBe(7);
    expect(outsideDetail.orgCode).toBe("OUTSIDE");
    expect(created).toMatchObject({ changed: true, result: { status: OrganizationStatus.Enable } });
    const createdRows = await getPg().db.query.organizations.findMany({
      columns: { parentId: true, level: true },
      where: { orgCode: "NEW-ROOT" },
    });
    expect(createdRows).toEqual([
      {
        parentId: -1,
        level: OrganizationLevel.One,
      },
    ]);
  });
});

function createService() {
  const repositories = createAdminApiRepositories(getPg().db);
  const unitOfWork = createAdminApiUnitOfWork({
    db: getPg().db,
    logger: { error: mock(() => undefined), warn: mock(() => undefined) },
    organizationDocumentJobProducer: {
      async enqueueOutboxEntries() {
        return { enqueued: 0 };
      },
    },
    userDocumentJobProducer: {
      enqueueOutboxEntries: mock(async () => ({ enqueued: 0, jobIds: [] })),
    } as never,
    clock: { nowDate: () => new Date("2026-08-23T00:00:00Z") },
  });
  return createOrganizationService({
    organizationRepository: repositories.organization,
    customAttributeDefinitions: repositories.customAttribute,
    responsibilityReader: repositories.organizationResponsibility,
    uow: mapUnitOfWork(unitOfWork, (tx) => ({
      organizationRepository: tx.repositories.organization,
      customAttributeDefinitions: tx.repositories.customAttribute,
      auditService: tx.auditService,
      responsibilityParentLifecycle: tx.responsibilityParentLifecycle,
      userDocumentInvalidation: tx.userDocumentInvalidation,
      organizationDocumentInvalidation: tx.organizationDocumentInvalidation,
    })),
  });
}

async function scopedAuthorization() {
  const { db } = getPg();
  const actor = await seedHrActor(db, [10, 20]);
  return await createTestAdminPolicy(db).getOrganizationAuthorization(actor);
}

async function seedOrganizationForest(db: DbClient) {
  await seedOrgTree(db, {
    id: 10,
    orgCode: "ROOT-A",
    orgName: "Root A",
    orderNum: 1,
    children: [
      { id: 11, orgCode: "A-BRANCH", orgName: "A Branch", businessParentId: 10, orderNum: 1 },
      { id: 12, orgCode: "A-LEAF", orgName: "A Leaf", businessParentId: 10, orderNum: 2 },
    ],
  });
  await seedOrgTree(db, {
    id: 20,
    orgCode: "ROOT-B",
    orgName: "Root B",
    orderNum: 2,
    children: [{ id: 21, orgCode: "B-LEAF", orgName: "B Leaf", businessParentId: 20, orderNum: 1 }],
  });
  await seedOrgTree(db, {
    id: 30,
    orgCode: "OUTSIDE",
    orgName: "Outside",
    orderNum: 3,
    children: [{ id: 31, orgCode: "OUT-LEAF", orgName: "Outside Leaf", businessParentId: 30, orderNum: 1 }],
  });
}
