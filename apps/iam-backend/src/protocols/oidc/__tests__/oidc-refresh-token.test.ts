import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { ClientSsoProtocol, ClientStatus } from "@iam/contracts-core";
import { OidcExchangeFailure, OidcProtocolError, OidcStateUnavailableError } from "../errors";
import { createOidcTokens, type OidcTokenClientAuthentication, type OidcTokenOptions } from "../sso";
import { digest, statePrefix } from "../state";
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
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis: { eval: unexpected },
    readSessionTtls: unexpected,
    assertOperationActive: requireSubjectAccessOperation,
  });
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

const now = Date.now();
const familyId = randomUUID();
const refreshDigest = digest(refreshToken);
const family = {
  familyId,
  clientId: "rp",
  userSessionId: randomUUID(),
  clientSessionId: randomUUID(),
  userSessionInstance: randomUUID(),
  clientSessionInstance: randomUUID(),
  version: 1,
  status: "active",
  currentGeneration: 2,
  currentDigest: "a".repeat(64),
  currentAccessDigest: "b".repeat(64),
  previousDigest: refreshDigest,
  metadata: { issuer, scope: "openid profile", authTime: String(now - 5000), amr: '["pwd"]' },
  createdAt: now - 2000,
  expiresAt: now + 300_000,
  replayRetentionExpiresAt: now + 300_000,
};
const usedRefresh = {
  version: 1,
  familyId,
  clientId: "rp",
  generation: 1,
  status: "used",
  digest: refreshDigest,
  issuedAt: now - 2000,
  usedAt: now - 1000,
  expiresAt: family.expiresAt,
};

test("refresh rejects a peer issuer before attempting replay revocation", async () => {
  const actions: string[] = [];
  const exchange = fixture({
    redis: {
      async eval(_script, _keys, prefix, accessPrefix, raw) {
        expect(prefix).toBe(statePrefix("test"));
        expect(accessPrefix).toBe(`${statePrefix("test")}token:`);
        actions.push(JSON.parse(raw ?? "").action);
        return JSON.stringify({ kind: "replayed", family, token: usedRefresh, now });
      },
    },
  });
  const error = await exchange({}, "https://peer.example/oidc");
  expect(error).toMatchObject({ errorCode: "invalid_grant" });
  expect(actions).toEqual(["inspect"]);
});

test.each(["", "profile", "openid profile", "openid unknown"])(
  "invalid scope %p preserves a grace-eligible refresh",
  async (scope) => {
    let writes = 0;
    const exchange = fixture({
      redis: {
        async eval(_script, _keys, _prefix, _accessPrefix, raw) {
          if (JSON.parse(raw ?? "").action !== "inspect") writes++;
          return JSON.stringify({ kind: "grace_eligible", family, token: usedRefresh, now });
        },
      },
    });
    const error = await exchange({ scope });
    expect(error).toMatchObject({ errorCode: "invalid_scope" });
    expect(writes).toBe(0);
  },
);

test("refresh replay reports revocation without including refresh identifiers", async () => {
  const exchange = fixture({
    redis: {
      async eval(_script, _keys, _prefix, _accessPrefix, raw) {
        const { action } = JSON.parse(raw ?? "");
        if (action === "inspect") return JSON.stringify({ kind: "replayed", family, token: usedRefresh, now });
        expect(action).toBe("replay");
        return JSON.stringify({
          kind: "revoked",
          familyId,
          revokedCurrentRefresh: true,
          revokedCurrentAccess: true,
        });
      },
    },
  });
  const error = await exchange();
  expect(error).toBeInstanceOf(OidcExchangeFailure);
  expect(error).toMatchObject({
    failure: { errorCode: "invalid_grant" },
    failureCode: "invalid_grant",
    consumption: "consumed",
    effect: { kind: "replay_family_revoked", status: "revoked" },
  });
  expect(JSON.stringify(error)).not.toContain(refreshToken);
  expect(JSON.stringify(error)).not.toContain(refreshDigest);
  expect(JSON.stringify(error)).not.toContain(familyId);
});

test.each(["corrupt", "unknown"] as const)("refresh maps %s Redis outcomes to OIDC state errors", async (outcome) => {
  const exchange = fixture({ redis: { eval: outcome === "unknown" ? unexpected : async () => "{}" } });
  const error = await exchange();
  expect(error).toBeInstanceOf(OidcStateUnavailableError);
  expect(error).toMatchObject({ outcome });
});
