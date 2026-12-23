import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { OrganizationDocumentChangedField } from "@backend/directory/source-changes";
import { createOrganizationDocumentQuery } from "@backend/documents/core/organization/query";
import type { OrganizationDocument } from "@backend/documents/core/organization/schema";
import { createOrganizationDocumentProcessor } from "@backend/documents/core/organization/worker";
import { registerRebuilds } from "@backend/documents/core/update";
import { createOrganizationDocumentRecorder } from "@backend/documents/jobs/documents/organization";
import { createSourceUnitOfWork, type SqlSession } from "@backend/platform/db";
import { createDrizzlePostgresTestHarness, type DrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { OrganizationDocumentSchema, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { sql } from "drizzle-orm";
import { drainDocuments, getDocumentQueue, resetDocumentQueue } from "../../../support/document-queue";
import { snapshotOrganizationDocuments } from "../../support/documents-testkit";

const clock = { nowDate: () => new Date() };
let record: ReturnType<typeof createOrganizationDocumentRecorder>;
let harness: DrizzlePostgresTestHarness;
let restore: () => Promise<void>;
beforeAll(async () => {
  harness = await createDrizzlePostgresTestHarness({ client: { max: 6, onnotice() {} } });
  record = createOrganizationDocumentRecorder({ boss: await getDocumentQueue(harness.db), clock });
  await seedPublishedTree();
  restore = await snapshotOrganizationDocuments(harness);
});
beforeEach(async () => {
  await resetDocumentQueue(harness.db);
  await restore();
});
afterAll(async () => {
  await harness?.close();
});

test("a new descendant published before its ancestor commits is covered by the committed subtree expansion", async () => {
  const ancestorChange = { id: 1, name: "Renamed root", rootName: "Renamed root", companyName: "Company" };
  const work = createWork();
  const ancestor = await holdSourceChange(work, ancestorChange.id, ["name"], async (sourceDb) => {
    await sourceDb.execute(sql`UPDATE organization SET org_name=${ancestorChange.name} WHERE id=${ancestorChange.id}`);
  });
  try {
    await createNewDescendant(work);
    await work.drain();
    const beforeCommit = await work.search("NEW-LEAF");
    expect(beforeCommit).toEqual([newDescendantDocument("Root", "Company")]);
    const oldVersion = await readPublicationVersion(4);
    expect(oldVersion).toEqual({ version: "1", sourceVersion: "1", dirtyAt: null });

    await ancestor.commit();
    await work.drain();
    const afterCommit = await work.search("NEW-LEAF");
    expect(afterCommit).toEqual([newDescendantDocument(ancestorChange.rootName, ancestorChange.companyName)]);
    const newVersion = await readPublicationVersion(4);
    expect(newVersion).toEqual({ version: "2", sourceVersion: "2", dirtyAt: null });
  } finally {
    await ancestor.commit();
  }
});

test("a descendant committed after the ancestor has expanded builds the new path from its own creation work", async () => {
  const work = createWork();
  const descendant = await holdNewDescendant(work);
  let ancestor: Awaited<ReturnType<typeof holdSourceChange>> | undefined;
  try {
    ancestor = await holdSourceChange(work, 2, ["name"], async (sourceDb) => {
      await sourceDb.execute(sql`UPDATE organization SET org_name='Renamed company' WHERE id=2`);
    });
    await ancestor.commit();
    await work.drain();
    const beforeDescendantCommit = await work.search("NEW-LEAF");
    expect(beforeDescendantCommit).toEqual([]);

    await descendant.commit();
    await work.drain();
    const afterDescendantCommit = await work.search("NEW-LEAF");
    expect(afterDescendantCommit).toEqual([newDescendantDocument("Root", "Renamed company")]);
    const version = await readPublicationVersion(4);
    expect(version).toEqual({ version: "1", sourceVersion: "1", dirtyAt: null });
  } finally {
    await ancestor?.commit();
    await descendant.commit();
  }
});

test("concurrent changes to two ancestors both advance the shared descendant and converge to one complete path", async () => {
  const work = createWork();
  await createNewDescendant(work);
  await work.drain();
  const root = await holdSourceChange(work, 1, ["name"], async (sourceDb) => {
    await sourceDb.execute(sql`UPDATE organization SET org_name='Renamed root' WHERE id=1`);
  });
  let company: Awaited<ReturnType<typeof holdSourceChange>> | undefined;
  try {
    company = await holdSourceChange(work, 2, ["name"], async (sourceDb) => {
      await sourceDb.execute(sql`UPDATE organization SET org_name='Renamed company' WHERE id=2`);
    });
    await company.commit();
    await root.commit();
  } finally {
    await company?.commit();
    await root.commit();
  }

  await work.drain();
  expect(await work.search("NEW-LEAF")).toEqual([newDescendantDocument("Renamed root", "Renamed company")]);
  expect(await readPublicationVersion(4)).toEqual({ version: "3", sourceVersion: "3", dirtyAt: null });
});

test("successive ancestor patches replace visible subtree membership and the entire path", async () => {
  const work = createWork();
  await createNewDescendant(work);
  await work.drain();
  await recordChange(work, 2, ["code", "name", "type", "status"], async (sourceDb) => {
    await sourceDb.execute(sql`UPDATE organization SET org_code='COMPANY-V2', org_name='Second company',
      org_type=${OrganizationType.TempDepartment}, status=${OrganizationStatus.Pause} WHERE id=2`);
  });

  await work.drain();
  expect(await work.search("NEW-LEAF")).toEqual([
    newDescendantDocument("Root", "Second company", "COMPANY-V2", OrganizationType.TempDepartment),
  ]);
  await recordChange(work, 2, ["code", "name", "status"], async (sourceDb) => {
    await sourceDb.execute(sql`UPDATE organization SET org_code='COMPANY-V3', org_name='Third company',
      status=${OrganizationStatus.Disable} WHERE id=2`);
  });

  await work.drain();
  const final = await work.search("NEW-LEAF");
  expect(final).toEqual([
    newDescendantDocument("Root", "Third company", "COMPANY-V3", OrganizationType.TempDepartment),
  ]);
  const version = await readPublicationVersion(4);
  expect(version).toEqual({ version: "3", sourceVersion: "3", dirtyAt: null });
  const oldSubtree = await work.searchSubtree("COMPANY-V2");
  const newSubtree = await work.searchSubtree("COMPANY-V3");
  expect(oldSubtree).toEqual([]);
  expect(newSubtree.map(({ code }) => code)).toEqual(["COMPANY-V3", "DEPARTMENT", "NEW-LEAF"]);
});

async function seedPublishedTree() {
  await harness.sql`INSERT INTO organization (id, org_code, org_name, parent_id, path, level, org_type, status)
    VALUES (1, 'ROOT', 'Root', -1, '/1', 1, ${OrganizationType.Company}, ${OrganizationStatus.Pause}),
      (2, 'COMPANY', 'Company', 1, '/1/2', 2, ${OrganizationType.Company}, ${OrganizationStatus.Disable}),
      (3, 'DEPARTMENT', 'Department', 2, '/1/2/3', 3, ${OrganizationType.Department}, ${OrganizationStatus.Pause})`;
  await harness.sql`INSERT INTO organization_closure (ancestor_id, descendant_id, depth)
    VALUES (1,1,0), (1,2,1), (1,3,2), (2,2,0), (2,3,1), (3,3,0)`;

  const requests = await harness.db.transaction((tx) =>
    registerRebuilds(tx, "organization", [1, 2, 3], clock.nowDate()),
  );
  const processor = createOrganizationDocumentProcessor({ db: harness.db, clock });
  expect((await processor.rebuild(requests, async () => {})).published).toEqual([1, 2, 3]);
}

function createWork() {
  const query = createOrganizationDocumentQuery(harness.db);
  return {
    uow: createSourceUnitOfWork(harness.db, { warn() {} }),
    drain: () => drainDocuments(harness.db, "organization"),
    async search(code: string) {
      const result = await query.search({
        filter: { field: "code", op: "eq", value: code },
        select: Object.keys(OrganizationDocumentSchema.shape),
      });
      return result.items.map((document) => OrganizationDocumentSchema.parse(document));
    },
    async searchSubtree(code: string) {
      const result = await query.search({
        select: Object.keys(OrganizationDocumentSchema.shape),
        filter: { exists: { path: "path", where: { field: "code", op: "eq", value: code } } },
      });
      return result.items.map((document) => OrganizationDocumentSchema.parse(document));
    },
  };
}

type Work = ReturnType<typeof createWork>;

async function recordChange(
  work: Work,
  organizationId: number,
  changedFields: readonly OrganizationDocumentChangedField[],
  write: (sourceDb: SqlSession) => Promise<void>,
  beforeCommit?: () => Promise<void>,
) {
  await work.uow.transaction(async (tx) => {
    await write(tx.db);
    await record(tx, [{ kind: "updated", organizationId, changedFields }]);
    await beforeCommit?.();
  });
}

async function createNewDescendant(work: Work, beforeCommit?: () => Promise<void>) {
  await work.uow.transaction(async (tx) => {
    await tx.db.execute(sql`INSERT INTO organization (id, org_code, org_name, parent_id, path, level, org_type, status)
      VALUES (4, 'NEW-LEAF', 'New leaf', 3, '/1/2/3/4', 4, ${OrganizationType.Department}, ${OrganizationStatus.Disable})`);
    await tx.db.execute(sql`INSERT INTO organization_closure (ancestor_id, descendant_id, depth)
      VALUES (1,4,3), (2,4,2), (3,4,1), (4,4,0)`);
    await record(tx, [{ kind: "created", organizationId: 4 }]);
    await beforeCommit?.();
  });
}

async function holdNewDescendant(work: Work) {
  return holdCommit((beforeCommit) => createNewDescendant(work, beforeCommit));
}

async function holdSourceChange(
  work: Work,
  organizationId: number,
  changedFields: readonly OrganizationDocumentChangedField[],
  write: (db: SqlSession) => Promise<void>,
) {
  return holdCommit((beforeCommit) => recordChange(work, organizationId, changedFields, write, beforeCommit));
}

async function holdCommit(run: (beforeCommit: () => Promise<void>) => Promise<void>) {
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const transaction = run(async () => {
    ready.resolve();
    await release.promise;
  });
  void transaction.catch(ready.reject);
  await ready.promise;
  return {
    async commit() {
      release.resolve();
      await transaction;
    },
  };
}

function newDescendantDocument(
  rootName: string,
  companyName: string,
  companyCode = "COMPANY",
  companyType = OrganizationType.Company,
): OrganizationDocument {
  return {
    code: "NEW-LEAF",
    name: "New leaf",
    type: OrganizationType.Department,
    status: OrganizationStatus.Disable,
    level: 4,
    isVirtual: false,
    isEntity: false,
    path: [
      { code: "ROOT", name: rootName, type: OrganizationType.Company, level: 1, distanceToTarget: 3 },
      { code: companyCode, name: companyName, type: companyType, level: 2, distanceToTarget: 2 },
      { code: "DEPARTMENT", name: "Department", type: OrganizationType.Department, level: 3, distanceToTarget: 1 },
      { code: "NEW-LEAF", name: "New leaf", type: OrganizationType.Department, level: 4, distanceToTarget: 0 },
    ],
  };
}

async function readPublicationVersion(organizationId: number) {
  const [row] = await harness.sql`
    SELECT requested_version AS version,source_version AS "sourceVersion",dirty_at AS "dirtyAt"
    FROM organization_document WHERE organization_id=${organizationId}`;
  return row;
}
