import { createUserDocumentQueryRepository } from "@backend/documents/core/user/query";
import type { DbClient } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import { createUserRepository } from "@backend/surfaces/auth/services/user/user.repository";

export function createAuthApiRepositories(db: DbClient) {
  return {
    audit: createAuditRepository(db),
    user: createUserRepository(db),
    userDocument: createUserDocumentQueryRepository(db),
  };
}

export type AuthApiRepositories = ReturnType<typeof createAuthApiRepositories>;
