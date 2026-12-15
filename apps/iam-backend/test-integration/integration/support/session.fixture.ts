import { createSessionKernel } from "@backend/identity/session-kernel";
import { createSubjectAccessReader } from "@backend/identity/subject-access";
import type { Database } from "@backend/platform/db";
import { users } from "@backend/platform/db/schema/public";
import { UserStatus } from "@iam/contracts-core";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { eq, sql } from "drizzle-orm";

export function createSessionFixture(db: Database) {
  const store = createSubjectAccessReader(db);
  const sessions = createSessionKernel<object>({
    db,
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
  }

  return {
    setAccess,
    async issueRoot(subjectIdentifier: string) {
      const account = await store.read(subjectIdentifier);
      if (account.kind !== "present") throw new Error("Expected a user");
      return await sessions.createUserSession({
        userId: account.userId,
        accessVersion: account.accessVersion,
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
