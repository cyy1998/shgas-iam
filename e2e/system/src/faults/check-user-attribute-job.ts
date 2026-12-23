import { DOCUMENT_RETENTION_SECONDS, documentQueues } from "@iam/backend/documents/jobs";
import { CustomAttributeCodeSchema } from "@iam/contracts-core/custom-attributes";
import { sql } from "drizzle-orm";
import { createE2eDatabase } from "../runtime/database.ts";

const attributeCode = CustomAttributeCodeSchema.parse(process.argv[2]);
const { db, close } = createE2eDatabase(process.env.DATABASE_URL);
try {
  const change = { kind: "custom-attribute-definition", entityType: "user", attributeCode };
  const jobs = await db.execute(sql`
    SELECT id FROM pgboss.job WHERE name=${documentQueues.user.expand} AND state='created'
      AND data @> ${JSON.stringify({ change })}::text::jsonb
      AND keep_until - start_after = ${DOCUMENT_RETENTION_SECONDS} * interval '1 second'`);
  if (jobs.length !== 1) throw new Error("Expected one durable user attribute expansion while Worker stopped");
} finally {
  await close();
}
