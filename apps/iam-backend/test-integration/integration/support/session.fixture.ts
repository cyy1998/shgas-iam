import { createSubjectAccessSessionStack } from "@backend/identity/subject-access";
import type { Database } from "@backend/platform/db";
import { users } from "@backend/platform/db/schema/public";
import { UserStatus } from "@iam/contracts-core";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { eq, sql } from "drizzle-orm";

export function createSessionFixture(db: Database) {
  const { kernel, checkLogin } = createSubjectAccessSessionStack({
    db,
    readSessionTtls: async () => SYSTEM_CONFIG_DEFAULTS.session,
  });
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
      const account = await checkLogin(subjectIdentifier);
      return kernel.run((sessions) => sessions.createUserSession({ ...account, amr: ["pwd"] }));
    },
    openCustomSsoSession(token: string) {
      return kernel.run(async (sessions) => {
        const root = await sessions.authenticateRoot(token);
        if (root.status !== "resolved") throw new Error("Missing root");
        const result = await sessions.openClientSession(root.value, { clientId: "expenses", protocol: "custom_sso" });
        if (!result.value) throw new Error("Cannot open fixture session");
        return result.value.clientSession.clientSessionId;
      });
    },
  };
}
