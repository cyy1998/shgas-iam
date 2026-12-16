import { expect, test } from "bun:test";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import { createSubjectAccessOperations } from "@backend/identity/subject-access";
import { ClientSsoProtocol, ClientStatus } from "@iam/contracts-core";
import { unusedDb, unusedKernel } from "../../__tests__/memory";
import { OidcProtocolError, OidcStateUnavailableError } from "../errors";
import { refreshScope } from "../refresh";
import {
  createOidcTokens,
  type OidcTokenClientAuthentication,
  type OidcTokenOptions,
  OidcTokenResponseSchema,
} from "../sso";

import { issuer, oidcClients } from "../testing/authorization";
import type { OidcTokenInput } from "../tokens";

const refreshToken = `or_${"q".repeat(43)}`;

function unexpected(): never {
  throw new Error("Unexpected dependency");
}

function fixture({
  enabled = true,
  status = ClientStatus.Enable,
  redis = { eval: unexpected },
  clientAuthentication = { authentication: "none" },
}: {
  enabled?: boolean;
  status?: ClientStatus;
  redis?: OidcTokenOptions["redis"];
  clientAuthentication?: OidcTokenClientAuthentication;
} = {}) {
  const operations = createSubjectAccessOperations({ store: { read: unexpected } });
  const kernel = unusedKernel();
  const clients: ClientSnapshotReader = {
    async acquire(clientId) {
      const snapshot = await oidcClients(status).acquire(clientId);
      if (snapshot.kind !== "present" || snapshot.value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc) unexpected();
      return {
        kind: "present",
        value: { ...snapshot.value, ssoConfig: { ...snapshot.value.ssoConfig, refreshToken: { enabled } } },
      };
    },
  };
  const tokens = createOidcTokens({
    kernel,
    clients,
    credentials: { authenticate: unexpected },
    subjectFacts: { read: unexpected },
    signing: { sign: unexpected, jwks: unexpected },
    redis,
    namespace: "test",
    db: unusedDb,
    tokenTtlSeconds: 300,
  });
  return async (
    input: Partial<Omit<OidcTokenInput, keyof OidcTokenClientAuthentication>> = {},
    selectedIssuer = issuer,
  ) => {
    try {
      await operations.run((operation) =>
        tokens
          .forOperation(operation, selectedIssuer)
          .exchange(
            { clientId: "rp", grantType: "refresh_token", refreshToken, ...input, ...clientAuthentication },
            unexpected,
          ),
      );
    } catch (error) {
      return error;
    }
    throw new Error("Expected exchange failure");
  };
}

test.each([
  [{ enabled: false }, {}, "unauthorized_client", 400],
  [{ status: ClientStatus.Maintenance }, { invalidParameters: true }, "temporarily_unavailable", 503],
  [{}, { invalidParameters: true }, "invalid_request", 400],
  [{}, { refreshToken: "" }, "invalid_request", 400],
  [{}, { code: "" }, "invalid_request", 400],
  [{}, { redirectUri: "" }, "invalid_request", 400],
  [{}, { codeVerifier: "" }, "invalid_request", 400],
  [{}, { refreshToken: `oa_${"r".repeat(43)}` }, "invalid_grant", 400],
] as const)("refresh rejects %# before consulting Redis", async (options, input, errorCode, status) => {
  const exchange = fixture(options);
  const error = await exchange(input);
  expect(error).toBeInstanceOf(OidcProtocolError);
  expect(error).toMatchObject({ errorCode, status });
});

test("refresh with Post authentication records a rejected method before consulting refresh state", async () => {
  const actions: string[] = [];
  const exchange = fixture({
    clientAuthentication: { authentication: "client_secret_post", clientIp: "192.0.2.10" },
    redis: {
      async eval(script, count, key) {
        expect(count).toBe(1);
        expect(key).toStartWith("test:client-auth-failures:");
        if (script.includes("GET")) {
          actions.push("check");
          return 0;
        }
        if (script.includes("INCR")) {
          actions.push("record");
          return 1;
        }
        return unexpected();
      },
    },
  });
  const error = await exchange();
  expect(error).toBeInstanceOf(OidcProtocolError);
  expect(error).toMatchObject({ errorCode: "invalid_client", status: 400 });
  expect(actions).toEqual(["check", "record"]);
});

test("an unavailable refresh store produces a retryable protocol failure", async () => {
  expect(await fixture()()).toBeInstanceOf(OidcStateUnavailableError);
});

test("a profile-only refresh is a valid token response without an ID Token", () => {
  const scope = refreshScope("openid profile", ["openid", "profile"], "profile profile");
  expect(scope).toBe("profile");
  const tokens = OidcTokenResponseSchema.parse({
    access_token: "access",
    token_type: "Bearer",
    expires_in: 60,
    refresh_token: "rotated",
    scope,
  });
  expect(tokens).not.toHaveProperty("id_token");
  expect(OidcTokenResponseSchema.safeParse({ ...tokens, extra: true }).success).toBe(false);
});

test.each([
  ["", ["openid", "profile"]],
  ["   ", ["openid", "profile"]],
  ["phone", ["openid", "profile", "phone"]],
  ["profile", ["openid"]],
] as const)("refresh rejects empty, ungranted or disallowed scope %j", (requested, allowed) => {
  expect(() => refreshScope("openid profile", allowed, requested)).toThrow(
    expect.objectContaining({ errorCode: "invalid_scope", status: 400 }),
  );
});
