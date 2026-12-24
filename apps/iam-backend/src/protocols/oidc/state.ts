import type { SessionDb } from "@backend/identity/session-kernel/postgres";
import { createAuthorizationStore } from "../authorization-store";
import { OidcStateUnavailableError } from "./errors";
import { codeRecordSchema, continuationSchema } from "./wire";

export function createOidcState(db: SessionDb) {
  return createAuthorizationStore(db, "oidc", continuationSchema, codeRecordSchema, OidcStateUnavailableError);
}
