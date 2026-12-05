import type { DbClient } from "@backend/platform/db";
import { createUserDocumentQueryRepository } from "./query/user-document-query.repository";
import { createUserDocumentQueryService } from "./query/user-document-query.service";

export function createUserLoginQuery(db: DbClient) {
  return createUserDocumentQueryService({ documentRepository: createUserDocumentQueryRepository(db) });
}

export type UserLoginQuery = ReturnType<typeof createUserLoginQuery>;
