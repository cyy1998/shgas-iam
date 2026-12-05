import { randomUUID } from "node:crypto";
import { createSessionRedisTestScope } from "@backend/identity/session-kernel/testing";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import { createSubjectAccessOperations, requireSubjectAccessOperation } from "@backend/identity/subject-access";
import { createOidcAuthorization } from "@backend/protocols/oidc/authorization";
import { createOidcRedisTestScope } from "@backend/protocols/oidc/testing";
import { authorizationParameters, issuer, oidcClients } from "@backend/protocols/oidc/testing/authorization";
import type { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";

export async function createOidcProtocolFixture({
  url,
  registerStopExecutor,
}: ReturnType<typeof createExclusiveRedisTestHarness>) {
  const scope = await createSessionRedisTestScope(url, { user: 120, client: 60 }, registerStopExecutor);
  const state = await createOidcRedisTestScope(url, registerStopExecutor);
  const kernel = scope.createFactoryForOperations<SubjectAccessOperation>(requireSubjectAccessOperation);
  const accessVersion = 1;
  const operations = createSubjectAccessOperations({
    store: {
      async read() {
        return { kind: "present", enabled: true, accessVersion };
      },
    },
  });
  const root = await operations.run(async (operation) => {
    const subjectIdentifier = randomUUID();
    const subjectContext = await operation.acquireForLogin(subjectIdentifier);
    return await kernel.forOperation(operation).createUserSession({
      subjectIdentifier,
      subjectContext,
      amr: ["pwd"],
    });
  });
  const oidc = createOidcAuthorization({
    kernel,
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
    operations,
    root,
    authorize,
    oidc,
  };
}
