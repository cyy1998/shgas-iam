import type { DbClient } from "@backend/platform/db";
import { userDocuments } from "@backend/platform/db/schema/public";
import { eq } from "drizzle-orm";
import type { PublishedUserDocument } from "./user/document";
import {
  parsePublishedUserDocumentRow,
  userDocumentPublicationValues as publicationValues,
  publishedUserDocumentColumns,
} from "./user/publication/user-document-columns";
import { createUserDocumentRowRepository } from "./user/publication/user-document-row.repository";
import { createCurrentUserDocumentProjectionBundle } from "./user/worker/user-document-projection";

export async function publishUserDocument(db: DbClient, userId: number, sourceVersion = "1") {
  const projection = createCurrentUserDocumentProjectionBundle();
  const document = await projection
    .createBuilder({ db, clock: { nowDate: () => new Date() }, batchSize: 100 })
    .buildOne({ userId, sourceVersion });
  if (document === null) throw new Error(`User Document source ${userId} is missing`);
  const published = await createUserDocumentRowRepository(db).upsert(document);
  if (!published) throw new Error(`User Document source ${userId} retained a newer publication`);
  return document;
}

export function userDocumentPublicationValues(document: PublishedUserDocument) {
  return { ...publicationValues(document), requestedVersion: document.sourceVersion };
}

/** Reads one fixture through the complete production row parser. */
export async function readPublishedUserDocument(db: DbClient, userId: number) {
  const [row] = await db
    .select(publishedUserDocumentColumns)
    .from(userDocuments)
    .where(eq(userDocuments.userId, userId));
  return row?.sourceVersion == null ? null : parsePublishedUserDocumentRow(row);
}

export { seedUserDocumentV2 } from "./testing/user-document-v2.fixture";
