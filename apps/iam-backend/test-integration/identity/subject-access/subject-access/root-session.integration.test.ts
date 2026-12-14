import { expect, test } from "bun:test";
import type { ClientSnapshotReader, ClientSnapshotValue } from "@backend/identity/client-snapshot";
import {
  createIamRootSessionService,
  createSubjectAccessSessionStack,
  IamRootClientUnauthorizedError,
} from "@backend/identity/subject-access";
import { users } from "@backend/platform/db/schema/public";
import { seedUser, useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { AuthzMaintenanceError, AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { ClientSsoProtocol, ClientStatus, SubjectClaim, UserStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";

const pg = useDrizzlePostgresTestHarness();
const config = {
  protocol: ClientSsoProtocol.CustomSso,
  callbackEndpoints: ["https://app.example/callback"],
  validRedirectUrls: ["https://iam.example.test"],
  subjectClaims: [SubjectClaim.SubjectIdentifier],
} satisfies NonNullable<ClientSnapshotValue["ssoConfig"]>;

async function fixture(options: { root?: "missing"; clientStatus?: ClientStatus } = {}) {
  const { db } = pg();
  const { subjectIdentifier } = await seedUser(db);
  const { kernel, operations } = createSubjectAccessSessionStack({
    db,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 60, clientSessionTtlSeconds: 60 }),
  });
  const token =
    options.root === "missing"
      ? "missing"
      : await operations.run(
          async (op) =>
            (
              await kernel
                .forOperation(op)
                .createUserSession({ ...(await op.acquireForLogin(subjectIdentifier)), amr: ["pwd"] })
            ).bearer,
        );
  const clients: ClientSnapshotReader = {
    async acquire(clientCode) {
      return {
        kind: "present",
        value: {
          clientCode,
          clientName: "IAM",
          status: options.clientStatus ?? ClientStatus.Enable,
          ssoEnabled: true,
          ssoConfig: config,
          admissionEnabled: false,
          admissionFilter: null,
        },
      };
    },
  };
  const roots = createIamRootSessionService({ kernel, clients });
  return { run: operations.run, roots, kernel, token, subjectIdentifier };
}

test("authenticates an active root with the accepted IAM config", async () => {
  const { run, roots, token, subjectIdentifier } = await fixture();
  const result = await run((operation) => roots.forOperation(operation).authenticateRoot(token));
  expect(result.observation.userSession.subjectIdentifier).toBe(subjectIdentifier);
  expect(result.config).toEqual(config);
});

test("distinguishes a missing root from IAM client rejection", async () => {
  const missing = await fixture({ root: "missing", clientStatus: ClientStatus.Disable });
  const missingError = await captureRejection(
    missing.run((operation) => missing.roots.forOperation(operation).authenticateRoot(missing.token)),
  );
  expect(missingError).toBeInstanceOf(AuthzUnauthorizedError);
  expect(missingError).not.toBeInstanceOf(IamRootClientUnauthorizedError);

  const disabled = await fixture({ clientStatus: ClientStatus.Disable });
  const rejected = await captureRejection(
    disabled.run((operation) =>
      disabled.roots.forOperation(operation).authenticateRoot(disabled.token, { rejectedMessage: "非法访问" }),
    ),
  );
  expect(rejected).toBeInstanceOf(IamRootClientUnauthorizedError);
  expect(rejected).toHaveProperty("message", "非法访问");
});

test("reports IAM client maintenance as retryable maintenance", async () => {
  const { run, roots, token } = await fixture({ clientStatus: ClientStatus.Maintenance });
  const error = await captureRejection(run((operation) => roots.forOperation(operation).authenticateRoot(token)));
  expect(error).toBeInstanceOf(AuthzMaintenanceError);
});

test("logout revokes the root without account permission and only falls back for a missing token", async () => {
  const { run, roots, token } = await fixture();
  await pg().db.update(users).set({ status: UserStatus.Disable });
  const fallbacks: string[] = [];
  const onMissingRoot = async (missing: string) => {
    fallbacks.push(missing);
  };
  await run(async (operation) => {
    const sessions = roots.forOperation(operation);
    expect(await sessions.logout(undefined, onMissingRoot)).toBe(true);
    expect(await sessions.logout(token, onMissingRoot)).toBe(true);
    expect(fallbacks).toEqual([]);
    expect(await sessions.logout(token, onMissingRoot)).toBe(true);
    expect(fallbacks).toEqual([token]);
  });
});
