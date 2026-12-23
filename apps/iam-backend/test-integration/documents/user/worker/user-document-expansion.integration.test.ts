import { expect, test } from "bun:test";
import { registerRebuilds } from "@backend/documents/core/update";
import { expandUserDocumentSource } from "@backend/documents/core/user/worker";
import { createUserDocumentAffectedUserRepository } from "@backend/documents/core/user/worker/affected-user.repository";
import { resetUserDocuments, useDocumentsPostgres } from "../../support/documents-testkit";

const observedAt = new Date("2026-10-26T10:00:00Z");
const pg = useDocumentsPostgres({ reset: resetUserDocuments });

test("a large position expansion registers every affected user and no unrelated employment", async () => {
  const count = 1_002;
  await seedEmployments(count + 1);
  await pg.sql`UPDATE employment SET pos_id=2 WHERE id=${count + 1}`;
  const requests = await pg.db.transaction(async (tx) => {
    const ids = await expandUserDocumentSource(tx, { kind: "position", positionId: 1 }, observedAt);
    return registerRebuilds(tx, "user", ids, observedAt);
  });
  expect(requests).toEqual(Array.from({ length: count }, (_, i) => ({ targetId: i + 1, version: "1" })));
  const [coverage] = await pg.sql`SELECT count(*)::int AS count, bool_and(
    source_version IS NULL AND requested_version=1 AND dirty_at IS NOT NULL AND subject_identifier IS NULL
    AND schema_version IS NULL AND published_at IS NULL AND NOT search_visible) AS pending FROM user_document`;
  expect(coverage).toEqual({ count, pending: true });
});

test("large responsibility employment lists retain every distinct affected user", async () => {
  const count = 1_002;
  await seedEmployments(count);
  // A user can hold several assignments; duplicate resolver output must not duplicate rebuild work.
  await pg.sql`UPDATE employment SET user_id=1, dept_id=id WHERE id IN (1001, 1002)`;
  const employmentIds = Array.from({ length: count }, (_, index) => count - index);
  employmentIds.push(1, 1001, 1002);
  const repository = createUserDocumentAffectedUserRepository(
    pg.db,
    {
      async resolveAffectedUserIds() {
        return [];
      },
    },
    {
      async resolveHolderEmploymentIds() {
        return employmentIds;
      },
      async resolveHolderEmploymentIdsByTypes() {
        return employmentIds;
      },
    },
  );
  const ids = await repository.findResponsibilityHoldersByTypeCodes(["head"], observedAt);
  expect(ids.length).toBe(count - 2);
  expect(new Set(ids).size).toBe(count - 2);
  expect(ids).toContain(1);
  expect(ids).toContain(1_000);
  expect(ids).not.toContain(1001);
  expect(ids).not.toContain(1_002);
});

async function seedEmployments(count: number) {
  await pg.sql`INSERT INTO employment (id, user_id, pos_id, dept_id, start_time)
    SELECT id, id, 1, 1, '2026-01-01'::timestamp FROM generate_series(1, ${count}) AS id`;
}
