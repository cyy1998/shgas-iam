import { expect, test } from "bun:test";
import type { ClientSnapshotValue } from "@backend/identity/client-snapshot";
import { createSubjectAccessOperations } from "@backend/identity/subject-access";
import { ClientSsoProtocol, ClientStatus, SubjectClaim } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { unusedKernel } from "../../__tests__/memory";
import { opaqueAuthorizationCode } from "../../authorization-code";
import { InvalidRedirectUriError } from "../authorization.error";
import { createCustomSsoAuthorizationCore } from "../protocol/authorization";
import { parseAuthorizationCode, randomHandle } from "../protocol/state";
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
  const kernel = unusedKernel();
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
  const authorization = createCustomSsoAuthorizationCore(
    {
      kernel,
      clients: { acquire: async () => ({ kind: "present", value: client }) },
      codeTtlSeconds: 30,
      continuationTtlSeconds: 60,
      redirectUrls: createSsoRedirectUrlValidator({ logger: { warn: unexpected } }),
      admission: { evaluate: unexpected },
    },
    {
      readContinuation: unexpected,
      consumeContinuation: unexpected,
      consumeTrustedResume: unexpected,
      saveCode: unexpected,
      async saveContinuation(pending) {
        writes.push(JSON.parse(JSON.stringify(pending)));
        return "a".repeat(43);
      },
    },
  );
  return {
    writes,
    authorize(url: string, callbackUrl?: string, resumeHandle?: string) {
      return operations.run((operation) =>
        authorization
          .forOperation(operation)
          .authorize({ clientCode: "rp", redirectUrl: url, callbackUrl, resumeHandle, state: "original" }),
      );
    },
  };
}

test("freezes the configured callback and original redirect in the login continuation", async () => {
  const f = fixture();
  const result = await f.authorize(redirectUrl);
  expect(result).toMatchObject({ kind: "login", continuationTtlSeconds: 60 });
  expect(f.writes).toEqual([{ clientCode: "rp", redirectUrl, callbackEndpoint, state: "original" }]);
});

test("rejects an invalid explicit callback before issuing a continuation", async () => {
  const f = fixture();
  const error = await captureRejection(f.authorize(redirectUrl, "/callback"));
  expect(error).toBeInstanceOf(InvalidRedirectUriError);
  expect(f.writes).toEqual([]);
});

test("rejects an unregistered redirect before consuming a trusted handle or issuing a continuation", async () => {
  const f = fixture();
  const error = await captureRejection(f.authorize("https://rp.example:8443/other", undefined, `tr_${"a".repeat(43)}`));
  expect(error).toBeInstanceOf(InvalidRedirectUriError);
  expect(f.writes).toEqual([]);
});

test("issues opaque authorization codes and accepts legacy codes during transition", () => {
  const codeId = randomHandle();
  const userSessionId = "00000000-0000-4000-8000-000000000001";
  const clientSessionId = "00000000-0000-4000-8000-000000000002";
  const code = opaqueAuthorizationCode(codeId);
  expect(code).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
  expect(parseAuthorizationCode(code)).toEqual({ kind: "opaque", code, codeId });
  const legacy = `${codeId}.${userSessionId}.${clientSessionId}`;
  expect(parseAuthorizationCode(legacy)).toEqual({ kind: "legacy", codeId, userSessionId, clientSessionId });
  for (const invalid of [
    codeId,
    code.slice(0, -1),
    `${code}x`,
    `tr_${codeId}`,
    `${legacy}.extra`,
    `${codeId}.other.${clientSessionId}`,
    legacy.slice(1),
  ]) {
    expect(parseAuthorizationCode(invalid)).toBeNull();
  }
});
