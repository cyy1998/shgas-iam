import type { createRefreshTokenStore, RefreshTokenFamilyRecord } from "./store";

type FamilyIdentity = Pick<
  RefreshTokenFamilyRecord,
  "familyId" | "userSessionId" | "clientSessionId" | "userSessionInstance" | "clientSessionInstance" | "clientId"
>;

export interface RefreshTokenFamilyPort<Payload, Metadata = Record<string, string>>
  extends Pick<
    ReturnType<typeof createRefreshTokenStore<Payload>>,
    | "generateBearer"
    | "issueFamily"
    | "rotateOrClaimGrace"
    | "revokeFamily"
    | "revokeOnReplay"
    | "compensateIssuedFamily"
  > {
  inspect(
    bearer: string,
    clientId: string,
  ): Promise<
    | { kind: "missing" | "expired" | "mismatch" | "family_revoked" }
    | { kind: "active" | "grace_eligible" | "replayed"; family: FamilyIdentity & { metadata: Metadata } }
  >;
}
