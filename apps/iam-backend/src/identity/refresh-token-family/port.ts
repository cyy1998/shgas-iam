import { randomBytes } from "node:crypto";
import type { z } from "zod";
import type { SessionDb } from "../session-kernel/postgres";
import {
  CorruptGracePayloadError,
  inspect,
  revokeFamily,
  revokeOidcRefreshToken,
  revokeOnReplay,
  rotateOrClaimGrace,
} from "./postgres-store";

export function createRefreshTokenStore<Payload, Metadata>({
  db,
  protocol,
  gracePayloadSchema,
  metadataSchema,
  unavailable,
}: {
  db: SessionDb;
  protocol: "oidc" | "custom_sso";
  gracePayloadSchema: z.ZodType<Payload>;
  metadataSchema: z.ZodType<Metadata>;
  unavailable: (outcome: "unknown" | "corrupt", options: ErrorOptions) => Error;
}) {
  function run<T>(work: Promise<T>) {
    return work.catch((cause: unknown) => {
      throw unavailable(cause instanceof CorruptGracePayloadError ? "corrupt" : "unknown", { cause });
    });
  }
  return {
    generateBearer: () => (protocol === "oidc" ? "or_" : "cr_") + randomBytes(32).toString("base64url"),
    async inspect(bearer: string, clientCode: string) {
      if (!(protocol === "oidc" ? /^or_[\w-]{43}$/u : /^cr_[\w-]{43}$/u).test(bearer))
        return { kind: "missing" as const };
      const result = await run(inspect(db, bearer, clientCode));
      if (!result.family) return { kind: result.kind };
      if (result.family.protocol !== protocol) return { kind: "mismatch" as const };
      const metadata = metadataSchema.safeParse(result.family.metadata);
      if (!metadata.success) throw unavailable("corrupt", { cause: metadata.error });
      return { kind: result.kind, family: { ...result.family, metadata: metadata.data } };
    },
    rotateOrClaimGrace(input: Omit<Parameters<typeof rotateOrClaimGrace<Payload>>[1], "gracePayloadSchema">) {
      return run(rotateOrClaimGrace(db, { ...input, gracePayloadSchema }));
    },
    async revokeFamily(id: string) {
      return { kind: (await run(revokeFamily(db, id))) ? ("revoked" as const) : ("family_revoked" as const) };
    },
    async revokeByBearer(bearer: string, clientCode: string, issuer: string) {
      if (protocol !== "oidc") return false;
      return run(revokeOidcRefreshToken(db, { refreshToken: bearer, clientCode, issuer }));
    },
    revokeOnReplay: (bearer: string, clientCode: string) => run(revokeOnReplay(db, bearer, clientCode)),
  };
}
export type RefreshTokenFamilyPort<Payload, Metadata = Record<string, never>> = ReturnType<
  typeof createRefreshTokenStore<Payload, Metadata>
>;
