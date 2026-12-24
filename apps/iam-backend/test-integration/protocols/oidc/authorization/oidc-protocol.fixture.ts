import { createSubjectAccessSessionStack } from "@backend/identity/subject-access";
import { createDrizzlePostgresTestHarness, seedUser } from "@backend/platform/db/testing";
import { createOidcAuthorization } from "@backend/protocols/oidc/sso";
import { createOidcPostgresTestScope } from "@backend/protocols/oidc/testing";
import { authorizationParameters, issuer, oidcClients } from "@backend/protocols/oidc/testing/authorization";
import type { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";

export async function createOidcProtocolFixture({
  url,
  registerStopExecutor,
}: ReturnType<typeof createExclusiveRedisTestHarness>) {
  const pg = await createDrizzlePostgresTestHarness();
  registerStopExecutor(pg.close);
  const { db } = pg;
  const state = await createOidcPostgresTestScope(db, url, registerStopExecutor);
  const { kernel, checkLogin } = createSubjectAccessSessionStack({
    db,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 120, clientSessionTtlSeconds: 60 }),
  });
  const { subjectIdentifier } = await seedUser(db);
  const root = await kernel.run(async (sessions) =>
    sessions.createUserSession({ ...(await checkLogin(subjectIdentifier)), amr: ["pwd"] }),
  );
  const oidc = createOidcAuthorization({
    kernel,
    db,
    codeTtlSeconds: 30,
    continuationTtlSeconds: 60,
    admission: {
      evaluate() {
        throw new Error("Disabled admission must skip document evaluation");
      },
    },
    clients: oidcClients(),
  });
  async function authorize(clientId: string, loggedIn = true) {
    return await oidc
      .forIssuer(issuer)
      .authorize(authorizationParameters(clientId), loggedIn ? { globalSessionToken: root.bearer } : {});
  }
  return {
    state,
    kernel,
    db,
    root,
    authorize,
    oidc,
  };
}
