import { randomUUID } from "node:crypto";
import { createOidcAuthorization } from "@iam/oidc";
import { createOidcRedisTestScope } from "@iam/oidc/testing";
import { createSessionRedisTestScope } from "@iam/session-kernel/testing";
import type { SubjectAccessOperation } from "@iam/subject-access";
import { createSubjectAccessOperations, requireSubjectAccessOperation } from "@iam/subject-access";
import { createSubjectAccessSessionRevocation } from "@iam/subject-access/session-kernel";
import type { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";
import { authorizationParameters, issuer, oidcClients } from "../../src/testing/authorization";

export async function createOidcProtocolFixture({
  url,
  registerStopExecutor,
}: ReturnType<typeof createExclusiveRedisTestHarness>) {
  const scope = await createSessionRedisTestScope(url, { user: 120, client: 60 }, registerStopExecutor);
  const state = await createOidcRedisTestScope(url, registerStopExecutor);
  const kernel = scope.createFactoryForOperations<SubjectAccessOperation>(requireSubjectAccessOperation);
  const generation = randomUUID();
  let operations: ReturnType<typeof createSubjectAccessOperations>;
  const revocation = createSubjectAccessSessionRevocation(kernel, {
    run: (callback) => operations.run(callback),
  });
  operations = createSubjectAccessOperations({
    barrier: {
      async readCommittedTransitionId() {
        return generation;
      },
    },
    revocation,
  });
  const root = await operations.run(async (operation) => {
    const subjectIdentifier = randomUUID();
    const permission = await operation.acquireForAuthentication(subjectIdentifier);
    return await kernel.forOperation(operation).createUserSession({
      subjectIdentifier,
      subjectContext: operation.getSubjectContext(permission),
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
