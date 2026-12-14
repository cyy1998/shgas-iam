import type { SessionDb } from "@backend/identity/session-kernel/postgres";
import {
  consumeTransientState,
  digest,
  readTransientState,
  saveTransientState,
} from "@backend/identity/session-kernel/postgres";
import { OidcStateUnavailableError } from "./errors";
import { logoutRecordSchema, type OidcLogoutRecord, OidcReturnHandleSchema, randomHandle } from "./wire";

export function createOidcLogoutState(db: SessionDb) {
  function key(handle: string, binding: string, xsrf: string) {
    return {
      kind: "oidc_logout" as const,
      handleDigest: digest(handle),
      browserDigest: digest(binding),
      csrfDigest: digest(xsrf),
    };
  }
  function run<T>(work: Promise<T>) {
    return work.catch((cause: unknown) => {
      throw new OidcStateUnavailableError("unknown", { cause });
    });
  }
  return {
    async save(
      input: Omit<OidcLogoutRecord, "version" | "expiresAt" | "browserDigest" | "csrfDigest">,
      binding: string,
      ttlSeconds: number,
    ) {
      const handle = randomHandle();
      const xsrf = randomHandle();
      await run(saveTransientState(db, { ...key(handle, binding, xsrf), payload: input, ttlSeconds }));
      return { handle, xsrf };
    },
    async read(handle: string, binding: string, xsrf: string) {
      if (![handle, binding, xsrf].every((x) => OidcReturnHandleSchema.safeParse(x).success)) return null;
      const row = await run(readTransientState(db, key(handle, binding, xsrf)));
      if (!row) return null;
      const result = logoutRecordSchema.safeParse({
        ...row.payload,
        version: 1,
        browserDigest: row.browserDigest.toString("hex"),
        csrfDigest: row.csrfDigest?.toString("hex"),
        expiresAt: row.expiresAt.getTime(),
      });
      if (!result.success) throw new OidcStateUnavailableError("corrupt");
      return { value: result.data };
    },
    async consume(handle: string, binding: string, xsrf: string) {
      return (await run(consumeTransientState(db, key(handle, binding, xsrf)))) !== null;
    },
  };
}
