import { expect, test } from "bun:test";
import { OrganizationCreateDtoSchema } from "@backend/directory/domain/organization";
import { createOrganizationCommands } from "@backend/directory/organization/admin";
import { createOrganizationDocumentQuery } from "@backend/documents/core/organization";
import { createSourceUnitOfWork } from "@backend/platform/db";
import { organizationDocuments, organizations } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { createAdminApiRepositories, createAdminDirectoryCommandDependencies } from "@backend/surfaces/admin/bootstrap";
import { OrganizationType } from "@iam/contracts-core";
import { drainDocuments } from "../../support/document-queue";
import { rejectDocumentJobs, useDocumentQueue } from "../support/user-document-workflow";

const getPg = useDrizzlePostgresTestHarness();

const getBoss = useDocumentQueue(getPg);

test("organization creation rolls back on enqueue failure and publishes after retry", async () => {
  const repositories = createAdminApiRepositories(getPg().db);
  const uow = createAdminDirectoryCommandDependencies({
    uow: createSourceUnitOfWork(getPg().db, { warn() {} }),
    clock: { nowDate: () => new Date() },
    boss: getBoss(),
  });
  const service = createOrganizationCommands({ ...uow, organizationRepository: repositories.organization });

  const input = OrganizationCreateDtoSchema.parse({
    orgCode: "RESTORED",
    orgName: "Restored",
    orgType: OrganizationType.Company,
  });
  await rejectDocumentJobs(getPg().db, () => service.setOrganization(input));
  expect(await getPg().db.select().from(organizations)).toEqual([]);
  expect(await getPg().db.select().from(organizationDocuments)).toEqual([]);
  expect(await service.setOrganization(input)).toMatchObject({ changed: true, result: { orgCode: "RESTORED" } });
  expect(await getPg().db.select().from(organizationDocuments)).toMatchObject([
    { requestedVersion: "1", sourceVersion: null, searchVisible: false },
  ]);
  await service.updateOrganization("RESTORED", { orgName: "Recovered" });
  await drainDocuments(getPg().db, "organization");
  const { items: documents } = await createOrganizationDocumentQuery(getPg().db).search({
    filter: { field: "code", op: "in", value: ["RESTORED"] },
    select: ["code", "name", "type", "status", "level", "isVirtual", "isEntity", "path"],
  });
  expect(documents).toMatchObject([{ code: "RESTORED", name: "Recovered" }]);
});
