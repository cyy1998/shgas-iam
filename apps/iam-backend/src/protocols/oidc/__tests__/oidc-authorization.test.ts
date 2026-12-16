import { expect, test } from "bun:test";
import { createSubjectAccessOperations } from "@backend/identity/subject-access";
import { captureRejection } from "@iam/test-support/assertions";
import { unusedKernel } from "../../__tests__/memory";
import { opaqueAuthorizationCode } from "../../authorization-code";
import { createOidcAuthorizationCore } from "../authorization";
import type { OidcBrowserInput } from "../continuation";
import { OidcProtocolError } from "../errors";
import { authorizationParameters, issuer, oidcClients, redirectUri } from "../testing/authorization";
import { parseOidcCode, randomHandle } from "../wire";

function unexpected(): never {
  throw new Error("Unexpected session, admission or subject lookup");
}

function fixture({ terminatedRoot = false } = {}) {
  const operations = createSubjectAccessOperations({
    store: { read: unexpected },
  });
  const kernel = unusedKernel();
  const writes: unknown[] = [];
  const authorization = createOidcAuthorizationCore(
    {
      kernel: terminatedRoot
        ? {
            forOperation(operation) {
              return {
                ...kernel.forOperation(operation),
                async resolveUserSession() {
                  return { status: "terminated" };
                },
              };
            },
          }
        : kernel,
      clients: oidcClients(),
      codeTtlSeconds: 30,
      continuationTtlSeconds: 60,
      admission: { evaluate: unexpected },
    },
    {
      readContinuation: unexpected,
      consumeContinuation: unexpected,
      saveCode: unexpected,
      updateCompletion: unexpected,
      async saveContinuation(pending) {
        writes.push(JSON.parse(JSON.stringify(pending)));
        return "a".repeat(43);
      },
    },
  );
  return {
    writes,
    authorize: (parameters: URLSearchParams, browser: OidcBrowserInput = {}) =>
      operations.run((operation) => authorization.forOperation(operation, issuer).authorize(parameters, browser)),
  };
}

test("a terminated root enters interactive login and clears the stale Cookie", async () => {
  const f = fixture({ terminatedRoot: true });
  const result = await f.authorize(authorizationParameters("rp"), { globalSessionToken: "unauthorized" });
  expect(result).toMatchObject({ kind: "login", clearGlobalSessionCookie: true });
});

test.each([
  ["response_type", "", "invalid_request"],
  ["response_type", "token", "unsupported_response_type"],
  ["response_mode", "json", "unsupported_response_mode"],
  ["scope", "profile", "invalid_scope"],
  ["code_challenge_method", "plain", "invalid_request"],
  ["code_challenge", "short", "invalid_request"],
  ["code_challenge", "a".repeat(44), "invalid_request"],
  ["code_challenge", `${"a".repeat(42)}~`, "invalid_request"],
  ["nonce", "", "invalid_request"],
  ["nonce", " ", "invalid_request"],
  ["nonce", "nonce\u0000", "invalid_request"],
  ["prompt", "none login", "invalid_request"],
  ["prompt", "none extension", "invalid_request"],
  ["prompt", "none none", "invalid_request"],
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

test.each(["", " ", "state\u0000", "state\u001f", "state\u007f"])(
  "rejects invalid state %p without echoing it",
  async (state) => {
    const f = fixture();
    const parameters = authorizationParameters("rp");
    parameters.set("state", state);
    const rejection = await captureRejection(f.authorize(parameters));
    expect(rejection).toBeInstanceOf(OidcProtocolError);
    expect(rejection).toMatchObject({
      errorCode: "invalid_request",
      response: { redirectUri, parameters: { iss: issuer, error: "invalid_request" } },
    });
    expect(rejection).not.toHaveProperty("response.parameters.state");
    expect(f.writes).toEqual([]);
  },
);

test.each(["", "1e2", "0x10", "01", "-1", "+1", " 1", "1\n", "0.5", "9007199254740992"])(
  "rejects invalid max_age %p before saving a continuation",
  async (maxAge) => {
    const f = fixture();
    const parameters = authorizationParameters("rp");
    parameters.set("max_age", maxAge);
    const rejection = await captureRejection(f.authorize(parameters));
    expect(rejection).toBeInstanceOf(OidcProtocolError);
    expect(rejection).toMatchObject({
      errorCode: "invalid_request",
      response: { redirectUri, parameters: { iss: issuer, error: "invalid_request" } },
    });
    expect(f.writes).toEqual([]);
  },
);

test.each([0, 1, Number.MAX_SAFE_INTEGER])("saves max_age %s when state is omitted", async (maxAge) => {
  const f = fixture();
  const parameters = authorizationParameters("rp");
  parameters.delete("state");
  parameters.set("max_age", String(maxAge));
  expect(await f.authorize(parameters)).toMatchObject({ kind: "login" });
  expect(f.writes).toEqual([
    expect.objectContaining({
      authorization: expect.objectContaining({ maxAge }),
    }),
  ]);
  expect(f.writes[0]).not.toHaveProperty("authorization.state");
});

test.each(["client_id", "redirect_uri", "unregistered redirect"])(
  "rejects an ambiguous or unregistered destination (%s) without a redirect response",
  async (variant) => {
    const f = fixture();
    const parameters = authorizationParameters("rp");
    if (variant === "unregistered redirect") parameters.set("redirect_uri", `${redirectUri}?added=1`);
    else parameters.append(variant, "duplicate");
    const rejection = await captureRejection(f.authorize(parameters));
    expect(rejection).toBeInstanceOf(OidcProtocolError);
    expect(rejection).toMatchObject({ errorCode: "invalid_request", response: undefined });
    expect(f.writes).toEqual([]);
  },
);

test("redirects to the registered URI when response_type is absent", async () => {
  const f = fixture();
  const parameters = authorizationParameters("rp");
  parameters.delete("response_type");
  expect(await captureRejection(f.authorize(parameters))).toMatchObject({
    errorCode: "invalid_request",
    response: { redirectUri, parameters: { state: "original-state" } },
  });
  expect(f.writes).toEqual([]);
});

test.each([
  ["state", "fragment", undefined],
  ["response_mode", "query", "original-state"],
  ["scope", "fragment", "original-state"],
] as const)("redirects duplicate %s only after validating the callback", async (key, mode, state) => {
  const f = fixture();
  const parameters = authorizationParameters("rp");
  parameters.set("response_mode", "fragment");
  parameters.append(key, "second");
  const rejection = await captureRejection(f.authorize(parameters));
  expect(rejection).toMatchObject({
    errorCode: "invalid_request",
    response: {
      redirectUri,
      responseMode: mode,
      parameters: { iss: issuer, error: "invalid_request", ...(state === undefined ? {} : { state }) },
    },
  });
  if (state === undefined) expect(rejection).not.toHaveProperty("response.parameters.state");
  expect(f.writes).toEqual([]);
});

test("preserves response mode and nonce while ignoring unsupported extension parameters and scopes", async () => {
  const f = fixture();
  const parameters = authorizationParameters("rp");
  parameters.set("response_mode", "form_post");
  parameters.set("nonce", "rp-nonce");
  parameters.set("scope", "openid offline_access openid email profile");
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

test.each(["original-state", undefined])("returns login_required for prompt=none with state %p", async (state) => {
  const f = fixture();
  const parameters = authorizationParameters("rp");
  if (state === undefined) parameters.delete("state");
  parameters.set("prompt", "none");
  expect(await f.authorize(parameters)).toEqual({
    kind: "response",
    clearGlobalSessionCookie: false,
    response: {
      redirectUri,
      responseMode: "query",
      parameters: {
        iss: issuer,
        error: "login_required",
        error_description: "Fresh authentication is required",
        ...(state === undefined ? {} : { state }),
      },
    },
  });
  expect(f.writes).toEqual([]);
});

test("issues opaque authorization codes and accepts legacy codes during transition", () => {
  const codeId = randomHandle();
  const userSessionId = "00000000-0000-4000-8000-000000000001";
  const clientSessionId = "00000000-0000-4000-8000-000000000002";
  const code = opaqueAuthorizationCode(codeId);
  expect(code).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
  expect(parseOidcCode(code)).toEqual({ kind: "opaque", code, codeId });
  const legacy = `${codeId}.${userSessionId}.${clientSessionId}`;
  expect(parseOidcCode(legacy)).toEqual({ kind: "legacy", codeId, userSessionId, clientSessionId });
  for (const invalid of [
    codeId,
    code.slice(0, -1),
    `${code}x`,
    `tr_${codeId}`,
    `${legacy}.extra`,
    `${codeId}.other.${clientSessionId}`,
    legacy.slice(1),
  ]) {
    expect(parseOidcCode(invalid)).toBeNull();
  }
});
