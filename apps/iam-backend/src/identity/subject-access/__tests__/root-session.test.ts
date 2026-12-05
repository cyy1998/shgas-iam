import { expect, test } from "bun:test";
import type { ClientSnapshotReader, ClientSnapshotValue } from "@backend/identity/client-snapshot";
import { createSessionKernel, SessionStorageError, type UserSession } from "@backend/identity/session-kernel";
import { AuthzMaintenanceError, AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { ClientSsoCallbackType, ClientSsoProtocol, ClientStatus, SubjectClaim } from "@iam/contracts-core";
import { z } from "zod";
import { IamRootClientUnauthorizedError, SubjectAccessDisabledError, SubjectAccessUnavailableError } from "../errors";
import {
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "../operation";
import type { SubjectAccessReadPort } from "../operation.port";
import { createIamRootSessionService, resolveOptionalPermittedRootSession } from "../session-kernel";
import { encodeSubjectAccessContext } from "../subject-context";

const subjectIdentifier = "00000000-0000-4000-8000-000000000001";
const instance = "00000000-0000-4000-8000-000000000002";
const token = "root-token";
const config = {
  protocol: ClientSsoProtocol.CustomSso,
  callbackType: ClientSsoCallbackType.Managed,
  validRedirectUrls: ["https://iam.example.test"],
  subjectClaims: [SubjectClaim.SubjectIdentifier],
} satisfies NonNullable<ClientSnapshotValue["ssoConfig"]>;

function fixture(
  options: {
    root?: "missing" | "corrupt" | "unreachable" | "identity_mismatch";
    readAccess?: SubjectAccessReadPort["read"];
    clientStatus?: ClientStatus;
    revoke?: "failed" | "unreachable";
  } = {},
) {
  const root: UserSession = {
    version: 1,
    kind: "userSession",
    userSessionId: instance,
    instance,
    subjectIdentifier,
    subjectContext: encodeSubjectAccessContext({
      version: 1,
      subjectIdentifier: options.root === "identity_mismatch" ? instance : subjectIdentifier,
      accessVersion: 1,
    }),
    authTime: 1000,
    createdAt: 1000,
    expiresAt: 61_000,
    state: "active",
    amr: ["pwd"],
  };
  let revoked = false;
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis: {
      async eval(_script, _keyCount, _prefix, input) {
        const { action } = z.object({ action: z.enum(["resolveUser", "revoke"]) }).parse(JSON.parse(String(input)));
        if (action === "revoke") {
          if (options.revoke === "unreachable") throw new Error("Redis unavailable");
          if (options.revoke === "failed") return JSON.stringify({ status: "failed", observedAt: 1000 });
          revoked = true;
          return JSON.stringify({ status: "terminated", observedAt: 1000 });
        }
        if (options.root === "unreachable") throw new Error("Redis unavailable");
        const status = revoked ? "terminated" : options.root === "identity_mismatch" ? "resolved" : options.root;
        return JSON.stringify({ status: status ?? "resolved", value: root, observedAt: 1000 });
      },
    },
    userSessionTtlSeconds: 60,
    clientSessionTtlSeconds: 60,
    assertOperationActive: requireSubjectAccessOperation,
  });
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
  const operations = createSubjectAccessOperations({
    store: { read: options.readAccess ?? (async () => ({ kind: "present", enabled: true, accessVersion: 1 })) },
  });
  const roots = createIamRootSessionService({ kernel, clients });
  return { run: operations.run, roots, kernel };
}

async function failureOf(task: Promise<unknown>) {
  try {
    await task;
  } catch (error) {
    return error;
  }
}

test("authenticates an active root with the accepted IAM config", async () => {
  const { run, roots } = fixture();
  const result = await run((operation) => roots.forOperation(operation).authenticateRoot(token));
  expect(result.observation.userSession.subjectIdentifier).toBe(subjectIdentifier);
  expect(result.config).toEqual(config);
});

test("distinguishes a missing root from IAM client rejection", async () => {
  const missing = fixture({ root: "missing", clientStatus: ClientStatus.Disable });
  const missingError = await failureOf(
    missing.run((operation) => missing.roots.forOperation(operation).authenticateRoot(token)),
  );
  expect(missingError).toBeInstanceOf(AuthzUnauthorizedError);
  expect(missingError).not.toBeInstanceOf(IamRootClientUnauthorizedError);

  const disabled = fixture({ clientStatus: ClientStatus.Disable });
  const rejected = await failureOf(
    disabled.run((operation) =>
      disabled.roots.forOperation(operation).authenticateRoot(token, { rejectedMessage: "非法访问" }),
    ),
  );
  expect(rejected).toBeInstanceOf(IamRootClientUnauthorizedError);
  expect(rejected).toHaveProperty("message", "非法访问");
});

test("reports IAM client maintenance as retryable maintenance", async () => {
  const { run, roots } = fixture({ clientStatus: ClientStatus.Maintenance });
  const error = await failureOf(run((operation) => roots.forOperation(operation).authenticateRoot(token)));
  expect(error).toBeInstanceOf(AuthzMaintenanceError);
});

test.each(["corrupt", "unreachable"] as const)("maps %s root state to subject access unavailable", async (root) => {
  const { run, roots } = fixture({ root });
  await run(async (operation) => {
    const sessions = roots.forOperation(operation);
    expect(await failureOf(sessions.resolvePermittedRoot(token))).toBeInstanceOf(SubjectAccessUnavailableError);
    expect(await failureOf(sessions.resolveOptionalPermittedRoot(token))).toBeInstanceOf(SubjectAccessUnavailableError);
    expect(await failureOf(sessions.logout(token))).toBeInstanceOf(SubjectAccessUnavailableError);
  });
});

test("OA treats operation denial as missing and reports identity mismatch as unavailable", async () => {
  const disabled = fixture({ readAccess: async () => ({ kind: "absent" }) });
  expect(
    await disabled.run((operation) => disabled.roots.forOperation(operation).resolveOptionalPermittedRoot(token)),
  ).toBeNull();

  const mismatch = fixture({ root: "identity_mismatch" });
  const error = await failureOf(
    mismatch.run((operation) => mismatch.roots.forOperation(operation).resolveOptionalPermittedRoot(token)),
  );
  expect(error).toBeInstanceOf(SubjectAccessUnavailableError);
  expect(error).toHaveProperty("cause.reason", "identity_mismatch");
});

test("OA propagates a plain disabled error while continuations can treat it as a missing root", async () => {
  const disabled = new SubjectAccessDisabledError();
  const { run, roots, kernel } = fixture({
    readAccess: async () => {
      throw disabled;
    },
  });
  await run(async (operation) => {
    expect(await failureOf(roots.forOperation(operation).resolveOptionalPermittedRoot(token))).toBe(disabled);
    const resolved = await resolveOptionalPermittedRootSession(kernel.forOperation(operation), operation, token);
    expect(resolved).toBeNull();
  });
});

test("optional resolution preserves storage errors by default", async () => {
  const { run, kernel } = fixture({ root: "unreachable" });
  const error = await failureOf(
    run((operation) => resolveOptionalPermittedRootSession(kernel.forOperation(operation), operation, token)),
  );
  expect(error).toBeInstanceOf(SessionStorageError);
});

test("logout revokes the root without account permission and only falls back for a missing token", async () => {
  const { run, roots } = fixture({ readAccess: async () => ({ kind: "absent" }) });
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

test.each(["failed", "unreachable"] as const)("logout reports %s revocation as unavailable", async (revoke) => {
  const { run, roots } = fixture({ revoke });
  const error = await failureOf(run((operation) => roots.forOperation(operation).logout(token)));
  expect(error).toBeInstanceOf(SubjectAccessUnavailableError);
});
