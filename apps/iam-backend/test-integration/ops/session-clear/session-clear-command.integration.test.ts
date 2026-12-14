import { expect, test } from "bun:test";
import { createPostgresLoginRestrictionStore } from "@backend/identity/login-restriction/postgres-login-restriction-store";
import { createUserSession, openClientSession, saveAccessToken } from "@backend/identity/session-kernel/postgres";
import { loginFailureEvents, users } from "@backend/platform/db/schema/public";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { runOpsCommand } from "../support/run-ops-command";

const pg = useDrizzlePostgresTestHarness();

test("inventory and verification leave sessions untouched, apply clears only session storage and is repeatable", async () => {
  const { db, databaseUrl } = pg();
  const { id: userId } = await seedUser(db);
  const session = await createUserSession(db, { userId, amr: ["pwd"], ttlSeconds: 60 });
  if (!session) throw new Error("missing session");
  const binding = { protocol: "custom_sso" as const, clientCode: "app", userSessionId: session.record.userSessionId };
  const child = await openClientSession(db, { ...binding, ttlSeconds: 60 });
  if (!child) throw new Error("missing client session");
  await saveAccessToken(db, {
    ...binding,
    clientSessionId: child.record.clientSessionId,
    bearer: "secret",
    ttlSeconds: 60,
  });
  await createPostgresLoginRestrictionStore(db).recordFailure({
    userId,
    triggerMethod: "password",
    failureMember: "attempt",
    config: { failureThreshold: 3, failureWindowSeconds: 60, restrictionDurationSeconds: 120 },
  });
  const { bearer } = session;
  async function run(mode: string, expectedExitCode = 0) {
    const { output } = await runOpsCommand({
      args: ["session", mode, "--writers-stopped", "--drained"],
      env: { IAM_OPS_DATABASE_URL: databaseUrl },
      expectedExitCode,
    });
    expect(output).not.toContain(bearer);
    return JSON.parse(output);
  }
  const tables = { user_session: 1, client_session: 1, access_token: 1 };
  expect(await run("inventory")).toMatchObject({ status: "completed", tables });
  expect(await run("verify", 1)).toMatchObject({ reason: "sessions-remain", tables });
  expect(await run("apply")).toMatchObject({ status: "completed", tables });
  expect(await run("verify")).toMatchObject({
    status: "completed",
    tables: { user_session: 0, client_session: 0, access_token: 0 },
  });
  expect(await run("apply")).toMatchObject({ tables: { user_session: 0 } });
  expect(await db.$count(users)).toBe(1);
  expect(await db.$count(loginFailureEvents)).toBe(1);
});
test("session clearing requires both maintenance acknowledgements", async () => {
  for (const flag of ["--writers-stopped", "--drained"]) {
    const { output } = await runOpsCommand({ args: ["session", "apply", flag], env: {}, expectedExitCode: 2 });
    expect(JSON.parse(output).reason).toBe("invalid-input");
  }
});
