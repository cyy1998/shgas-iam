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
  const { kernel, operations } = createSubjectAccessSessionStack({
    db,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 120, clientSessionTtlSeconds: 60 }),
  });
  const root = await operations.run(async (operation) => {
    const { subjectIdentifier } = await seedUser(db);
    const account = await operation.acquireForLogin(subjectIdentifier);
    return await kernel.forOperation(operation).createUserSession({
      ...account,
      amr: ["pwd"],
    });
  });
  const oidc = createOidcAuthorization({
    kernel,
    db,
    redis: state.redis,
    namespace: state.namespace,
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
    return await operations.run((operation) =>
      oidc
        .forOperation(operation, issuer)
        .authorize(authorizationParameters(clientId), loggedIn ? { globalSessionToken: root.bearer } : {}),
    );
  }
  return {
    state,
    kernel,
    db,
    operations,
    root,
    authorize,
    oidc,
  };
}
