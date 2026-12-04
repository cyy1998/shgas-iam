import { expect, test } from "bun:test";
import type { ClientSnapshotValue } from "@backend/identity/client-snapshot";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { ClientSsoCallbackType, ClientSsoProtocol, ClientStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { InvalidRedirectUriError } from "../authorization.error";
import { createSsoRedirectUrlValidator } from "../internal/redirect-url.validator";
import { createCustomSsoAuthorization } from "../protocol/authorization";
import { parseBusinessCode } from "../protocol/state";

const redirectUrl = "https://rp.example:8443/orders/view?tab=open";
const callbackEndpoint = "https://business.example/redeem";

function unexpected(): never {
  throw new Error("Unexpected session, admission or subject lookup");
}

function fixture(callbackType: ClientSsoCallbackType) {
  const operations = createSubjectAccessOperations({
    barrier: { readCommittedTransitionId: unexpected },
    revocation: { revokePrincipalSession: unexpected, revokeUserSessions: unexpected },
  });
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis: { eval: unexpected },
    userSessionTtlSeconds: 120,
    clientSessionTtlSeconds: 60,
    assertOperationActive: requireSubjectAccessOperation,
  });
  const config = {
    protocol: ClientSsoProtocol.CustomSso as const,
    validRedirectUrls: ["https://rp.example:8443/orders/*"],
    subjectClaims: [],
  };
  const client: ClientSnapshotValue = {
    clientCode: "rp",
    clientName: "RP",
    status: ClientStatus.Enable,
    ssoEnabled: true,
    ssoConfig:
      callbackType === ClientSsoCallbackType.Managed
        ? { ...config, callbackType }
        : { ...config, callbackType, callbackEndpoint },
    admissionEnabled: false,
    admissionFilter: null,
  };
  const writes: unknown[] = [];
  const authorization = createCustomSsoAuthorization({
    kernel,
    clients: { acquire: async () => ({ kind: "present", value: client }) },
    redis: {
      async eval(_script: string, _keys: number, _key: string, payload?: string) {
        if (!payload) throw new Error("Expected a continuation payload");
        writes.push(JSON.parse(payload));
        return "OK";
      },
    },
    namespace: "custom",
    codeTtlSeconds: 30,
    continuationTtlSeconds: 60,
    redirectUrls: createSsoRedirectUrlValidator({ logger: { warn: unexpected } }),
    admission: { evaluate: unexpected },
  });
  return {
    writes,
    authorize(url: string) {
      return operations.run((operation) =>
        authorization.forOperation(operation).authorize({ clientCode: "rp", redirectUrl: url, state: "original" }),
      );
    },
  };
}

test.each([
  [ClientSsoCallbackType.Managed, "https://rp.example:8443/sso/callback"],
  [ClientSsoCallbackType.Business, callbackEndpoint],
] as const)(
  "freezes the %s callback and original redirect in the login continuation",
  async (callbackType, callback) => {
    const f = fixture(callbackType);
    const result = await f.authorize(redirectUrl);
    expect(result).toMatchObject({ kind: "login", continuationTtlSeconds: 60 });
    expect(f.writes).toMatchObject([
      { clientCode: "rp", redirectUrl, callbackEndpoint: callback, redeemer: callbackType, state: "original" },
    ]);
  },
);

test("rejects an unregistered redirect before issuing a continuation", async () => {
  const f = fixture(ClientSsoCallbackType.Managed);
  const error = await captureRejection(f.authorize("https://rp.example:8443/other"));
  expect(error).toBeInstanceOf(InvalidRedirectUriError);
  expect(f.writes).toEqual([]);
});

test("requires an opaque handle and both original session IDs in a Code", () => {
  const codeId = "a".repeat(43);
  const userSessionId = "00000000-0000-4000-8000-000000000001";
  const clientSessionId = "00000000-0000-4000-8000-000000000002";
  const code = `${codeId}.${userSessionId}.${clientSessionId}`;
  expect(parseBusinessCode(code)).toEqual({ codeId, userSessionId, clientSessionId });
  for (const invalid of [codeId, `${code}.extra`, `${codeId}.other.${clientSessionId}`, code.slice(1)]) {
    expect(parseBusinessCode(invalid)).toBeNull();
  }
});
