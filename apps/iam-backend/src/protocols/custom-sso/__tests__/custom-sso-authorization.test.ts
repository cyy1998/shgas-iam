import { expect, test } from "bun:test";
import type { ClientSnapshotValue } from "@backend/identity/client-snapshot";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { ClientSsoProtocol, ClientStatus, SubjectClaim } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { InvalidRedirectUriError } from "../authorization.error";
import { createCustomSsoAuthorization } from "../protocol/authorization";
import { parseAuthorizationCode } from "../protocol/state";
import { createSsoRedirectUrlValidator } from "../redirect-url.validator";

const redirectUrl = "https://rp.example:8443/orders/view?tab=open";
const callbackEndpoint = "https://business.example/redeem";

function unexpected(): never {
  throw new Error("Unexpected session, admission or subject lookup");
}

function fixture(callbackEndpoints = [callbackEndpoint]) {
  const operations = createSubjectAccessOperations({
    store: { read: unexpected },
  });
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis: { eval: unexpected },
    readSessionTtls: async () => ({ userSessionTtlSeconds: 120, clientSessionTtlSeconds: 60 }),
    assertOperationActive: requireSubjectAccessOperation,
  });
  const config = {
    protocol: ClientSsoProtocol.CustomSso as const,
    validRedirectUrls: ["https://rp.example:8443/orders/*"],
    callbackEndpoints,
    subjectClaims: [SubjectClaim.SubjectIdentifier],
  };
  const client: ClientSnapshotValue = {
    clientCode: "rp",
    clientName: "RP",
    status: ClientStatus.Enable,
    ssoEnabled: true,
    ssoConfig: config,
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
    authorize(url: string, callbackUrl?: string) {
      return operations.run((operation) =>
        authorization
          .forOperation(operation)
          .authorize({ clientCode: "rp", redirectUrl: url, callbackUrl, state: "original" }),
      );
    },
  };
}

test("freezes the configured callback and original redirect in the login continuation", async () => {
  const f = fixture();
  const result = await f.authorize(redirectUrl);
  expect(result).toMatchObject({ kind: "login", continuationTtlSeconds: 60 });
  expect(f.writes).toEqual([
    { clientCode: "rp", redirectUrl, callbackEndpoint, state: "original", browserDigest: expect.any(String) },
  ]);
});

test("rejects an invalid explicit callback before issuing a continuation", async () => {
  const f = fixture();
  const error = await captureRejection(f.authorize(redirectUrl, "/callback"));
  expect(error).toBeInstanceOf(InvalidRedirectUriError);
  expect(f.writes).toEqual([]);
});

test("rejects an unregistered redirect before issuing a continuation", async () => {
  const f = fixture();
  const error = await captureRejection(f.authorize("https://rp.example:8443/other"));
  expect(error).toBeInstanceOf(InvalidRedirectUriError);
  expect(f.writes).toEqual([]);
});

test("requires an opaque handle and both original session IDs in a Code", () => {
  const codeId = "a".repeat(43);
  const userSessionId = "00000000-0000-4000-8000-000000000001";
  const clientSessionId = "00000000-0000-4000-8000-000000000002";
  const code = `${codeId}.${userSessionId}.${clientSessionId}`;
  expect(parseAuthorizationCode(code)).toEqual({ codeId, userSessionId, clientSessionId });
  for (const invalid of [codeId, `${code}.extra`, `${codeId}.other.${clientSessionId}`, code.slice(1)]) {
    expect(parseAuthorizationCode(invalid)).toBeNull();
  }
});
