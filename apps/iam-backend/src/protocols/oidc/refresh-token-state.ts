import { createRefreshTokenStore, RefreshTokenStateUnavailableError } from "@backend/identity/refresh-token-family";
import { z } from "zod";
import { OidcStateUnavailableError } from "./errors";
import { type OidcStateRedis, statePrefix } from "./state";
import { refreshMetadataSchema } from "./token-record";
import { OidcTokenResponseSchema } from "./wire";

const gracePayloadSchema = OidcTokenResponseSchema.extend({
  refresh_token: z.string().regex(/^or_[\w-]{43}$/u),
});

function mapStateErrors<Args extends unknown[], Result>(operation: (...args: Args) => Promise<Result>) {
  return async (...args: Args) => {
    try {
      return await operation(...args);
    } catch (error) {
      if (error instanceof RefreshTokenStateUnavailableError) throw new OidcStateUnavailableError(error.outcome);
      throw error;
    }
  };
}

export function createOidcRefreshTokenState(
  redis: OidcStateRedis,
  namespace: string,
  accessTokenKeyPrefix: string,
  graceWindowMs: number,
) {
  const store = createRefreshTokenStore({
    redis,
    prefix: statePrefix(namespace),
    accessTokenKeyPrefix,
    bearerPrefix: "or_",
    graceWindowMs,
    gracePayloadSchema,
  });
  return {
    generateBearer: store.generateBearer,
    issueFamily: mapStateErrors(store.issueFamily),
    inspect: mapStateErrors(async (bearer: string, clientId: string) => {
      const result = await store.inspect(bearer, clientId);
      if (result.kind !== "active" && result.kind !== "grace_eligible" && result.kind !== "replayed") return result;
      const metadata = refreshMetadataSchema.safeParse(result.family.metadata);
      if (!metadata.success) throw new OidcStateUnavailableError("corrupt");
      return { ...result, family: { ...result.family, metadata: metadata.data } };
    }),
    rotateOrClaimGrace: mapStateErrors(store.rotateOrClaimGrace),
    revokeFamily: mapStateErrors(store.revokeFamily),
    revokeOnReplay: mapStateErrors(store.revokeOnReplay),
    compensateIssuedFamily: mapStateErrors(store.compensateIssuedFamily),
  };
}
