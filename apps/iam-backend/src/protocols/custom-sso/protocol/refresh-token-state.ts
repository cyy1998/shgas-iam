import { createRefreshTokenStore } from "@backend/identity/refresh-token-family";
import type { SessionDb } from "@backend/identity/session-kernel/postgres";
import { z } from "zod";
import { CustomSsoStateUnavailableError } from "../authorization.error";

const gracePayloadSchema = z
  .object({
    sid: z.string().min(1),
    ttl: z.number().int().positive(),
    refreshToken: z.string().min(1),
    refreshTtl: z.number().int().positive(),
  })
  .strict();
export function createCustomSsoRefreshTokenState(db: SessionDb) {
  return createRefreshTokenStore({
    db,
    protocol: "custom_sso",
    gracePayloadSchema,
    metadataSchema: z.strictObject({}),
    unavailable: (outcome, options) => new CustomSsoStateUnavailableError(outcome, options),
  });
}
