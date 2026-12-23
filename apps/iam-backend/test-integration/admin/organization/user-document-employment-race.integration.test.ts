import { beforeEach, expect, test } from "bun:test";
import { createCreateEmploymentUseCase } from "@backend/directory/employment/internal/create";
import { createOrganizationCommands } from "@backend/directory/organization/admin";
import { createInternalUserDocumentQuery } from "@backend/documents/core/user";
import { enqueueRebuilds } from "@backend/documents/jobs";
import { createSourceUnitOfWork } from "@backend/platform/db";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedOrgTree, seedPosition, seedUser } from "@backend/platform/db/testing/seed";
import { createAdminApiRepositories, createAdminDirectoryCommandDependencies } from "@backend/surfaces/admin/bootstrap";
import { OrganizationType } from "@iam/contracts-core";
import { drainDocuments } from "../../support/document-queue";
import { useDocumentQueue } from "../support/user-document-workflow";

const observedAt = new Date("2026-10-26T12:00:00Z");
const clock = { nowDate: () => observedAt };
const logger = { info() {}, warn() {}, error() {} };
const getHarness = useDrizzlePostgresTestHarness();

const getBoss = useDocumentQueue(getHarness);
beforeEach(async () => {
  const { db } = getHarness();
  await seedUser(db, { username: "holder", name: "Holder" });
  await seedOrgTree(db, {
    id: 10,
    orgCode: "ANCESTOR",
    orgName: "Old ancestor",
    orgType: OrganizationType.Company,
    children: [{ id: 11, businessParentId: 10, orgCode: "CHILD", orgName: "Child" }],
  });
  await seedPosition(db, { posCode: "POSITION", posName: "Position" });
});

function runtime(pause?: { reached: () => void; released: Promise<void> }) {
  const source = createAdminDirectoryCommandDependencies({
    uow: createSourceUnitOfWork(getHarness().db, logger),
    clock,
    boss: getBoss(),
  });
  const repositories = createAdminApiRepositories(getHarness().db);
  const organization = createOrganizationCommands({
    organizationRepository: repositories.organization,
    ...source,
    async recordUserDocumentChanges(tx, changes) {
      await source.recordUserDocumentChanges(tx, changes);
      pause?.reached();
      await pause?.released;
    },
  });
  const employment = createCreateEmploymentUseCase(source);

  return {
    organization,
    employment,
    flush: () => drainDocuments(getHarness().db, "user"),
    detail: createInternalUserDocumentQuery(getHarness().db),
  };
}

test("a committed ancestor change repairs the old document published by a concurrent first employment", async () => {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const context = runtime({ reached: () => reached.resolve(), released: release.promise });
  const update = context.organization.updateOrganization("ANCESTOR", { orgName: "New ancestor" });
  try {
    await reached.promise;
    await context.employment.execute({ username: "holder", orgCode: "CHILD", posCode: "POSITION" });
    await context.flush();
    const [older] = await getHarness().db.query.userDocuments.findMany();
    const before = await context.detail.getDetailByUsername("holder", "internal");
    expect(before.employments[0]?.organization.path[0]?.name).toBe("Old ancestor");
    release.resolve();
    await update;
    await context.flush();
    if (!older) throw new Error("Missing initial publication");
    await getHarness().db.transaction((tx) =>
      enqueueRebuilds(getBoss(), tx, "user", [{ targetId: older.userId, version: older.requestedVersion }]),
    );
    await context.flush();
    const after = await context.detail.getDetailByUsername("holder", "internal");
    expect(after.employments[0]?.organization.path[0]?.name).toBe("New ancestor");
  } finally {
    release.resolve();
    await Promise.allSettled([update]);
  }
}, 15_000);

test.each(["organization-first", "employment-first"])(
  "serial %s updates publish the same committed ancestor name",
  async (order) => {
    const context = runtime();
    if (order === "organization-first") {
      await context.organization.updateOrganization("ANCESTOR", { orgName: "New ancestor" });
      await context.flush();
    }
    await context.employment.execute({ username: "holder", orgCode: "CHILD", posCode: "POSITION" });
    await context.flush();
    if (order === "employment-first") {
      await context.organization.updateOrganization("ANCESTOR", { orgName: "New ancestor" });
      await context.flush();
    }
    const result = await context.detail.getDetailByUsername("holder", "internal");
    expect(result.employments[0]?.organization.path[0]?.name).toBe("New ancestor");
  },
);
