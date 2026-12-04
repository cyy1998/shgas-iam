import { expect, test } from "bun:test";
import { createOrganizationDocumentInvalidation } from "@backend/documents/core/organization/producer";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "@backend/documents/core/organization/query";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedOrgTree } from "@backend/platform/db/testing/seed";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import { OrganizationDocumentSchema } from "@iam/contracts-core";
import { createOrganizationDocumentTestRuntime } from "../../support/documents-testkit";

const getHarness = useDrizzlePostgresTestHarness({ client: { max: 6, onnotice() {} } });

test("repair recovers a committed subtree change whose wakeup never reached the queue", async () => {
  await seedOrgTree(getHarness().db, {
    id: 1,
    orgCode: "ROOT",
    orgName: "Root",
    children: [{ id: 2, orgCode: "CHILD", orgName: "Child" }],
  });
  const { processor, sourceJobs, rebuildJobs, drain } = createOrganizationDocumentTestRuntime(getHarness().db);
  await processor.backfillAllOrganizations();
  await drain();
  const uow = createUnitOfWork({
    db: getHarness().db,
    logger: { warn() {}, error() {} },
    createTxPorts(db, lifecycle) {
      return {
        db,
        invalidation: createOrganizationDocumentInvalidation({
          db,
          lifecycle,
          jobProducer: {
            async enqueueOutboxEntries() {
              throw new Error("queue unavailable");
            },
          },
        }),
      };
    },
  });
  await uow.transaction(async ({ db, invalidation }) => {
    await db.execute("UPDATE organization SET org_name='Recovered root' WHERE id=1");
    await invalidation.recordChanges([{ kind: "updated", organizationId: 1, changedFields: ["name"] }]);
  });
  const repair = await processor.repairFailedOrStale({ staleBefore: new Date(0), limit: 10 });
  for (const payload of sourceJobs.splice(0)) await processor.processOutbox(payload);
  // Lose the second-stage wakeup too: persisted dirty work remains recoverable independently.
  rebuildJobs.splice(0);
  const documents = await processor.repairFailedOrStale({ staleBefore: new Date(0), limit: 10 });
  for (const payload of rebuildJobs.splice(0)) await processor.processRebuild(payload);
  const query = createOrganizationDocumentQueryService({
    repository: createOrganizationDocumentQueryRepository(getHarness().db),
  });
  const result = await query.search({
    select: Object.keys(OrganizationDocumentSchema.shape),
    filter: { field: "code", op: "eq", value: "CHILD" },
  });
  const versions = await getHarness()
    .sql`SELECT version,status FROM organization_document_rebuild_state ORDER BY organization_id`;
  expect(repair.outbox).toEqual({ selected: 1, enqueued: 1, failed: 0 });
  expect(documents.rebuilds).toEqual({ selected: 2, enqueued: 2, failed: 0 });
  expect(result.items[0]?.path).toMatchObject([{ name: "Recovered root" }, { name: "Child" }]);
  expect([...versions]).toEqual([
    { version: "2", status: "processed" },
    { version: "2", status: "processed" },
  ]);
});
