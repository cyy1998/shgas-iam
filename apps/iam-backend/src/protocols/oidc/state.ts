import type { SessionDb } from "@backend/identity/session-kernel/postgres";
import {
  consumeTransientState,
  digest as hash,
  readAuthorizationCode,
  readTransientState,
  saveAuthorizationCode,
  saveTransientState,
  updateTransientState,
} from "@backend/identity/session-kernel/postgres";
import { z } from "zod";
import { matchesCodeBinding, opaqueAuthorizationCode } from "../authorization-code";
import { OidcStateUnavailableError } from "./errors";
import {
  codeDigest,
  codeRecordSchema,
  continuationSchema,
  digest,
  digestSchema,
  type OidcCodeRecord,
  type OidcContinuation,
  OidcReturnHandleSchema,
  parseCompletionDigest,
  parseOidcCode,
  randomHandle,
} from "./wire";

export { codeDigest, digest, parseOidcCode } from "./wire";

type Proof = { kind: "guard" | "qr"; digest: string } | { kind: "existing" };
const completionPayload = z.object({
  authorization: z.object({ issuer: z.string() }),
  reauthFrom: z.unknown().optional(),
});

function nextCompletion(current: string | null, reauthFrom: unknown, proof: Proof) {
  let { root, guard } = parseCompletionDigest(current);
  if (proof.kind === "qr") root = digestSchema.parse(proof.digest);
  else if (proof.kind === "guard") guard = digestSchema.parse(proof.digest);
  else if (!reauthFrom) guard = "";
  return root ? `qr:${root}:${guard}` : guard || null;
}

export function createOidcState(db: SessionDb) {
  function run<T>(work: Promise<T>) {
    return work.catch((cause: unknown) => {
      throw new OidcStateUnavailableError("unknown", { cause });
    });
  }
  function key(handle: string, binding: string) {
    return { kind: "oidc_cont" as const, handleDigest: hash(handle), browserDigest: hash(binding) };
  }
  return {
    async saveCode(record: OidcCodeRecord) {
      const { codeId, ...payload } = codeRecordSchema.parse(record);
      const { userSessionId, clientSessionId, clientId } = payload;
      await run(
        saveAuthorizationCode(db, {
          protocol: "oidc",
          clientCode: clientId,
          userSessionId,
          clientSessionId,
          issuer: payload.issuer,
          codeDigest: hash(opaqueAuthorizationCode(codeId)),
          payload,
          lifetime: { issuedAt: payload.issuedAt, expiresAt: payload.expiresAt },
        }),
      );
    },
    async readCode(clientCode: string, code: string) {
      const identity = parseOidcCode(code);
      if (!identity) return null;
      const expected = codeDigest(clientCode, identity);
      const row = await run(
        readAuthorizationCode(db, { protocol: "oidc", clientCode, codeDigest: Buffer.from(expected, "hex") }),
      );
      if (!row) return null;
      const parsed = codeRecordSchema.safeParse({ ...row.payload, codeId: identity.codeId });
      if (
        !parsed.success ||
        parsed.data.clientId !== clientCode ||
        parsed.data.issuer !== row.issuer ||
        !matchesCodeBinding(identity, parsed.data, row)
      )
        throw new OidcStateUnavailableError("corrupt");
      return parsed.data;
    },
    async saveContinuation(
      input: Omit<OidcContinuation, "version" | "expiresAt" | "browserDigest">,
      binding: string,
      ttlSeconds: number,
    ) {
      const handle = randomHandle();
      await run(
        saveTransientState(db, {
          ...key(handle, binding),
          ttlSeconds,
          payload: input,
          completionDigest: input.completionDigest,
        }),
      );
      return handle;
    },
    async readContinuation(handle: string, binding: string) {
      if (!OidcReturnHandleSchema.safeParse(handle).success || !binding) return null;
      const row = await run(readTransientState(db, key(handle, binding)));
      if (!row) return null;
      const parsed = continuationSchema.safeParse({
        ...row.payload,
        version: 1,
        completionDigest: row.completionDigest,
        browserDigest: digest(binding),
        expiresAt: row.expiresAt.getTime(),
      });
      if (!parsed.success) throw new OidcStateUnavailableError("corrupt");
      return parsed.data;
    },
    async consumeContinuation(handle: string, binding: string) {
      if (!OidcReturnHandleSchema.safeParse(handle).success || !binding) return false;
      return (await run(consumeTransientState(db, key(handle, binding)))) !== null;
    },
    async updateCompletion(handle: string, binding: string, issuer: string, proof: Proof) {
      if (!OidcReturnHandleSchema.safeParse(handle).success || !binding) return false;
      return run(
        updateTransientState(db, key(handle, binding), (row) => {
          const { authorization, reauthFrom } = completionPayload.parse(row.payload);
          if (authorization.issuer !== issuer) return null;
          return { completionDigest: nextCompletion(row.completionDigest, reauthFrom, proof) };
        }),
      );
    },
  };
}
