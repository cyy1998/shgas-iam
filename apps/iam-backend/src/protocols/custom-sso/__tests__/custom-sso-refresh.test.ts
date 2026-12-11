import { expect, mock, test } from "bun:test";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { AuthzMaintenanceError, AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { AuthErrorCode } from "@iam/contracts-auth";
import { ClientSsoProtocol, ClientStatus, SubjectClaim } from "@iam/contracts-core";
import {
  CustomSsoClientAuthError,
  CustomSsoRefreshFailure,
  CustomSsoStateUnavailableError,
  createCustomSsoOperations,
  InvalidSsoClientError,
} from "../sso";

const bearer = `cr_${"r".repeat(43)}`;

function fixture({
  enabled = true,
  ssoEnabled = true,
  maintenance = false,
  validSecret = true,
  authError,
}: {
  enabled?: boolean;
  ssoEnabled?: boolean;
  maintenance?: boolean;
  validSecret?: boolean;
  authError?: Error;
} = {}) {
  const evalState = mock(async (): Promise<unknown> => JSON.stringify({ kind: "missing" }));
  const recordFailure = mock(async () => 1);
  const redis = {
    async eval(script: string, _keyCount: number, ...args: (string | number)[]) {
      const key = args[0];
      if (typeof key === "string" && key.startsWith("protocol:custom-sso:client-auth-failures:")) {
        return script.includes("INCR") ? await recordFailure() : 0;
      }
      return await evalState();
    },
  };
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis,
    namespace: "session",
    assertOperationActive: requireSubjectAccessOperation,
    readSessionTtls: async () => ({ userSessionTtlSeconds: 120, clientSessionTtlSeconds: 60 }),
  });
  const acquire = mock<ClientSnapshotReader["acquire"]>(async () => ({
    kind: "present",
    value: {
      clientCode: "app",
      clientName: "App",
      ssoEnabled,
      status: maintenance ? ClientStatus.Maintenance : ClientStatus.Enable,
      admissionEnabled: false,
      admissionFilter: null,
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackEndpoints: ["https://app.example/callback"],
        validRedirectUrls: ["https://app.example/callback"],
        subjectClaims: [SubjectClaim.SubjectIdentifier],
        refreshToken: { enabled },
      },
    },
  }));
  const custom = createCustomSsoOperations({
    redis,
    namespace: "protocol",
    kernel,
    credentials: {
      authenticate: async () => {
        if (authError) throw authError;
        return validSecret ? { clientCode: "app" } : null;
      },
    },
    clients: { acquire },
    projection: {
      async resolve() {
        throw new Error("Unexpected subject projection");
      },
    },
    tokenTtlSeconds: 30,
  });
  const operations = createSubjectAccessOperations({ store: { read: async () => ({ kind: "absent" }) } });
  async function rejectRefresh(refreshToken = bearer, invalidParameters = false) {
    try {
      await operations.run((operation) =>
        custom.forOperation(operation).refresh({
          clientCode: "app",
          clientSecret: "secret",
          clientIp: "192.0.2.10",
          refreshToken,
          invalidParameters,
        }),
      );
    } catch (error) {
      return error;
    }
    throw new Error("Refresh unexpectedly succeeded");
  }
  return { rejectRefresh, evalState, acquire, recordFailure };
}

test("invalid credentials prevent client and refresh-state lookups", async () => {
  const f = fixture({ validSecret: false, maintenance: true });
  expect(await f.rejectRefresh("", true)).toBeInstanceOf(CustomSsoClientAuthError);
  expect(f.recordFailure).toHaveBeenCalledTimes(1);
  expect(f.acquire).not.toHaveBeenCalled();
  expect(f.evalState).not.toHaveBeenCalled();
});

test("post-authentication invalid client is classified without recording an authentication failure", async () => {
  const f = fixture({ ssoEnabled: false });
  const failure = await f.rejectRefresh("", true);
  expect(failure).toBeInstanceOf(CustomSsoRefreshFailure);
  expect(failure).toMatchObject({
    outcome: "not_attempted",
    effect: { kind: "none" },
    failure: expect.any(InvalidSsoClientError),
    failureCode: AuthErrorCode.InvalidSsoClient,
  });
  expect(f.recordFailure).not.toHaveBeenCalled();
  expect(f.evalState).not.toHaveBeenCalled();
});

test.each([
  { options: { maintenance: true }, errorType: AuthzMaintenanceError },
  { options: { enabled: false }, errorType: BadRequestError },
  { options: {}, errorType: BadRequestError },
])("preflight failure does not access refresh state", async ({ options, errorType }) => {
  const f = fixture(options);
  const failure = await f.rejectRefresh("", true);
  expect(failure).toBeInstanceOf(CustomSsoRefreshFailure);
  expect(failure).toMatchObject({ outcome: "not_attempted", effect: { kind: "none" }, failure: expect.any(errorType) });
  expect(f.evalState).not.toHaveBeenCalled();
});

test("rejects an access credential without consulting refresh state", async () => {
  const f = fixture();
  const failure = await f.rejectRefresh(`cs_${"r".repeat(43)}`);
  expect(failure).toMatchObject({ outcome: "missing", failure: expect.any(AuthzUnauthorizedError) });
  expect(f.evalState).not.toHaveBeenCalled();
});

test.each([
  { stateOutcome: "unknown" as const, expectedRefreshOutcome: "not_attempted" as const },
  { stateOutcome: "corrupt" as const, expectedRefreshOutcome: "corrupt" as const },
])(
  "maps read-only inspect $stateOutcome to $expectedRefreshOutcome",
  async ({ stateOutcome, expectedRefreshOutcome }) => {
    const f = fixture();
    if (stateOutcome === "unknown") f.evalState.mockRejectedValueOnce(new Error("Redis unavailable"));
    else f.evalState.mockResolvedValueOnce("invalid Redis reply");
    const failure = await f.rejectRefresh();
    expect(failure).toMatchObject({
      outcome: expectedRefreshOutcome,
      effect: { kind: "none" },
      failure: expect.any(CustomSsoStateUnavailableError),
      failureCode: `state_${stateOutcome}`,
    });
  },
);

test("credential lookup storage failure wraps as not_attempted CustomSsoRefreshFailure", async () => {
  const authError = new Error("Credential DB unavailable");
  const f = fixture({ authError });
  const failure = await f.rejectRefresh();
  expect(failure).toBeInstanceOf(CustomSsoRefreshFailure);
  expect(failure).toMatchObject({
    outcome: "not_attempted",
    effect: { kind: "none" },
    failure: authError,
    failureCode: "unavailable",
  });
  expect(f.acquire).not.toHaveBeenCalled();
  expect(f.evalState).not.toHaveBeenCalled();
});
