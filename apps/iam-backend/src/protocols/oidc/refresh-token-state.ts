import { createRefreshTokenStore } from "@backend/identity/refresh-token-family";
import type { SessionDb } from "@backend/identity/session-kernel/postgres";
import { z } from "zod";
import { OidcStateUnavailableError } from "./errors";
import { refreshMetadataSchema } from "./token-record";
import { OidcTokenResponseSchema } from "./wire";

const gracePayloadSchema = OidcTokenResponseSchema.extend({
  refresh_token: z.string().regex(/^or_[\w-]{43}$/u),
});
export function createOidcRefreshTokenState(db: SessionDb) {
  return createRefreshTokenStore({
    db,
    protocol: "oidc",
    gracePayloadSchema,
    metadataSchema: refreshMetadataSchema,
    unavailable: (outcome, options) => new OidcStateUnavailableError(outcome, options),
  });
}
