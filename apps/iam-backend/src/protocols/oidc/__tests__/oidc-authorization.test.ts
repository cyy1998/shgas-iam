import { expect, test } from "bun:test";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { captureRejection } from "@iam/test-support/assertions";
import { createOidcAuthorization } from "../authorization";
import { OidcProtocolError } from "../errors";
import { authorizationParameters, issuer, oidcClients, redirectUri } from "../testing/authorization";

function unexpected(): never {
  throw new Error("Unexpected session, admission or subject lookup");
}

function fixture() {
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
  const writes: unknown[] = [];
  const authorization = createOidcAuthorization({
    kernel,
    clients: oidcClients(),
    redis: {
      async eval(_script: string, _keys: number, _key: string, payload?: string) {
        if (!payload) throw new Error("Expected a continuation payload");
        writes.push(JSON.parse(payload));
        return "OK";
      },
    },
    namespace: "oidc",
    codeTtlSeconds: 30,
    continuationTtlSeconds: 60,
    admission: { evaluate: unexpected },
  });
  return {
    writes,
    authorize: (parameters: URLSearchParams) =>
      operations.run((operation) => authorization.forOperation(operation, issuer).authorize(parameters, {})),
  };
}

test.each([
  ["response_type", "token", "unsupported_response_type"],
  ["response_mode", "json", "unsupported_response_mode"],
  ["scope", "profile", "invalid_scope"],
  ["state", " ", "invalid_request"],
  ["code_challenge_method", "plain", "invalid_request"],
  ["code_challenge", "short", "invalid_request"],
  ["prompt", "none login", "invalid_request"],
  ["max_age", "-1", "invalid_request"],
  ["request_uri", "https://rp.example/request", "request_uri_not_supported"],
])("rejects %s=%s with a protocol error and no saved continuation", async (parameter, value, errorCode) => {
  const f = fixture();
  const parameters = authorizationParameters("rp");
  parameters.set(parameter, value);
  const rejection = await captureRejection(f.authorize(parameters));
  expect(rejection).toBeInstanceOf(OidcProtocolError);
  expect(rejection).toMatchObject({
    errorCode,
    response: { redirectUri, parameters: { iss: issuer, error: errorCode } },
  });
  expect(f.writes).toEqual([]);
});

test.each(["duplicate", "unregistered redirect"])("rejects %s without a redirect response", async (variant) => {
  const f = fixture();
  const parameters = authorizationParameters("rp");
  if (variant === "duplicate") parameters.append("state", "second");
  else parameters.set("redirect_uri", `${redirectUri}?added=1`);
  const rejection = await captureRejection(f.authorize(parameters));
  expect(rejection).toBeInstanceOf(OidcProtocolError);
  expect(rejection).toMatchObject({ errorCode: "invalid_request", response: undefined });
  expect(f.writes).toEqual([]);
});

test("preserves response mode and nonce while ignoring unsupported extension parameters and offline scope", async () => {
  const f = fixture();
  const parameters = authorizationParameters("rp");
  parameters.set("response_mode", "form_post");
  parameters.set("nonce", "rp-nonce");
  parameters.set("scope", "openid offline_access openid");
  parameters.set("resource", "https://resource.example");
  parameters.set("claims", "{}");
  parameters.set("custom_extension", "ignored");
  expect(await f.authorize(parameters)).toMatchObject({ kind: "login", ttl: 60 });
  expect(f.writes).toMatchObject([
    {
      authorization: {
        issuer,
        clientId: "rp",
        redirectUri,
        state: "original-state",
        responseMode: "form_post",
        nonce: "rp-nonce",
        scope: "openid",
        codeChallengeMethod: "S256",
      },
    },
  ]);
});

test("returns login_required for prompt=none without saving a continuation", async () => {
  const f = fixture();
  const parameters = authorizationParameters("rp");
  parameters.set("prompt", "none");
  expect(await f.authorize(parameters)).toMatchObject({
    kind: "response",
    response: {
      redirectUri,
      responseMode: "query",
      parameters: { iss: issuer, state: "original-state", error: "login_required" },
    },
  });
  expect(f.writes).toEqual([]);
});
