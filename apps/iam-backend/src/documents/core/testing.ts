import type { DbClient } from "@backend/platform/db";
import { userDocuments } from "@backend/platform/db/schema/public";
import { eq } from "drizzle-orm";
import { parsePublishedUserDocumentRow, publishedUserDocumentColumns } from "./user/publication/user-document-columns";
import { createCurrentUserDocumentProjectionBundle } from "./user/worker/user-document-projection";

/** Publishes a source-backed document through the same builder and row owner as the Worker. */
export async function publishUserDocument(db: DbClient, userId: number, sourceVersion = "1") {
  const projection = createCurrentUserDocumentProjectionBundle();
  const document = await projection
    .createBuilder({ db, clock: { nowDate: () => new Date() }, batchSize: 100 })
    .buildOne({ userId, sourceVersion });
  if (document === null) throw new Error(`User Document source ${userId} is missing`);
  const published = await projection.createRowRepository(db).upsert(document);
  if (!published) throw new Error(`User Document source ${userId} retained a newer publication`);
  return document;
}

export { userDocumentPublicationValues } from "./user/publication/user-document-columns";

/** Reads one fixture through the complete production row parser. */
export async function readPublishedUserDocument(db: DbClient, userId: number) {
  const [row] = await db
    .select(publishedUserDocumentColumns)
    .from(userDocuments)
    .where(eq(userDocuments.userId, userId));
  return row ? parsePublishedUserDocumentRow(row) : null;
}

export { seedUserDocumentV2 } from "./testing/user-document-v2.fixture";
