import { createRefreshTokenStore, RefreshTokenStateUnavailableError } from "@backend/identity/refresh-token-family";
import { z } from "zod";
import { type CustomSsoStateRedis, CustomSsoStateUnavailableError, createCustomSsoStateRedis } from "./state-redis";

const gracePayloadSchema = z
  .object({
    sid: z.string().min(1),
    ttl: z.number().int().positive(),
    refreshToken: z.string().min(1),
    refreshTtl: z.number().int().positive(),
  })
  .strict();

export function createCustomSsoRefreshTokenState(
  redis: CustomSsoStateRedis,
  namespace: string,
  { accessTokenKeyPrefix, graceWindowMs = 5_000 }: { accessTokenKeyPrefix: string; graceWindowMs?: number },
) {
  const { prefix } = createCustomSsoStateRedis(redis, namespace);
  const store = createRefreshTokenStore({
    redis,
    prefix,
    accessTokenKeyPrefix,
    bearerPrefix: "cr_",
    graceWindowMs,
    gracePayloadSchema,
  });

  async function mapUnavailable<T>(operation: Promise<T>): Promise<T> {
    try {
      return await operation;
    } catch (error) {
      if (error instanceof RefreshTokenStateUnavailableError) throw new CustomSsoStateUnavailableError(error.outcome);
      throw error;
    }
  }

  return {
    generateBearer: store.generateBearer,
    issueFamily: (input: Parameters<typeof store.issueFamily>[0]) => mapUnavailable(store.issueFamily(input)),
    inspect: (bearer: string, clientId: string) => mapUnavailable(store.inspect(bearer, clientId)),
    rotateOrClaimGrace: (input: Parameters<typeof store.rotateOrClaimGrace>[0]) =>
      mapUnavailable(store.rotateOrClaimGrace(input)),
    revokeFamily: (familyId: string) => mapUnavailable(store.revokeFamily(familyId)),
    revokeOnReplay: (bearer: string, clientId: string) => mapUnavailable(store.revokeOnReplay(bearer, clientId)),
    compensateIssuedFamily: (familyId: string, bearer: string) =>
      mapUnavailable(store.compensateIssuedFamily(familyId, bearer)),
  };
}
