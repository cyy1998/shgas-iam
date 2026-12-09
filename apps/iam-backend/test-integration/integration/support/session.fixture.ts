import { createSessionKernel } from "@backend/identity/session-kernel";
import { createSubjectAccessStore, encodeSubjectAccessContext } from "@backend/identity/subject-access";
import type { Database } from "@backend/platform/db";
import { users } from "@backend/platform/db/schema/public";
import type { Env } from "@backend/surfaces/integration/env";
import { UserStatus } from "@iam/contracts-core";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { eq, sql } from "drizzle-orm";
import type Redis from "ioredis";

export function createSessionFixture(redis: Redis, env: Env, db: Database) {
  const store = createSubjectAccessStore({ db, redis });
  const sessions = createSessionKernel<object>({
    redis,
    ...env.sessionKernel,
    readSessionTtls: async () => SYSTEM_CONFIG_DEFAULTS.session,
    assertOperationActive() {},
  }).forOperation({});
  async function setAccess(subjectIdentifier: string, state: "enabled" | "disabled") {
    await db
      .update(users)
      .set({
        status: state === "enabled" ? UserStatus.Enable : UserStatus.Disable,
        accessVersion: state === "disabled" ? sql`${users.accessVersion} + 1` : undefined,
      })
      .where(eq(users.subjectIdentifier, subjectIdentifier));
    await store.invalidate(subjectIdentifier);
  }

  return {
    setAccess,
    async issueRoot(subjectIdentifier: string) {
      const account = await store.read(subjectIdentifier);
      const accessVersion = account.kind === "present" ? account.accessVersion : 1;
      return await sessions.createUserSession({
        subjectIdentifier,
        subjectContext: encodeSubjectAccessContext({ version: 1, subjectIdentifier, accessVersion }),
        amr: ["pwd"],
      });
    },
    async openCustomSsoSession(root: Awaited<ReturnType<typeof sessions.createUserSession>>["observation"]) {
      const result = await sessions.openClientSession(root, { clientId: "expenses", protocol: "custom_sso" });
      if (result.status !== "created" && result.status !== "reused")
        throw new Error(`Cannot open fixture session: ${result.status}`);
      return result.value.clientSession.clientSessionId;
    },
  };
}
