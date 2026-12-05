import { userDocuments } from "@backend/platform/db/schema/public";
import { sql } from "drizzle-orm";
import { USER_DOCUMENT_SCHEMA_VERSION } from "../document";

export const currentVisibleUserDocument = sql`${userDocuments.searchVisible} AND ${userDocuments.schemaVersion} = ${USER_DOCUMENT_SCHEMA_VERSION}`;
