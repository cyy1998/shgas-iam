import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { ClientSsoProtocol, ClientStatus, SubjectClaim } from "@iam/contracts-core";
import { createPermittedClientSubjectProjectionService } from "@iam/contracts-core/subject-projection";
import { captureRejection } from "@iam/test-support/assertions";
import { clientAuthRateLimiter, login, memoryCodes, memoryTokens, unexpected } from "../../__tests__/memory";
import { createCustomSsoAuthorizationCore } from "../protocol/authorization";
import type { CustomSsoCodeRecord } from "../protocol/continuation";
import { type CustomSsoExchangeResult, createCustomSsoOperationsCore } from "../protocol/operations";
import type { CustomSsoProtocolStores, CustomSsoRefreshResult } from "../protocol/ports";
import { type CustomSsoTokenRecord, tokenRecordSchema } from "../protocol/token-authentication";
import { createSsoRedirectUrlValidator } from "../redirect-url.validator";

const client = { clientCode: "rp", clientSecret: "secret", clientIp: "192.0.2.1" };
const redirectUri = "https://rp.example/orders/home";
const codeVerifier = "custom-sso-verifier".repeat(3);

async function fixture() {
  const { kernel, run, globalSessionToken, subjectIdentifier, subjectFacts } = await login();
  const clients: ClientSnapshotReader = {
    acquire: async (clientCode) => ({
      kind: "present",
      value: {
        clientCode,
        clientName: "RP",
        status: ClientStatus.Enable,
        ssoEnabled: true,
        admissionEnabled: false,
        admissionFilter: null,
        ssoConfig: {
          protocol: ClientSsoProtocol.CustomSso,
          validRedirectUrls: ["https://rp.example/orders/*"],
          callbackEndpoints: ["https://rp.example/redeem"],
          subjectClaims: [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileUsername],
          refreshToken: { enabled: true },
        },
      },
    }),
  };
  const { tokens, refreshTokens } = memoryTokens<CustomSsoTokenRecord, CustomSsoRefreshResult, Record<string, string>>(
    "cr_",
    tokenRecordSchema.parse,
    (metadata) => metadata,
  );
  const stores: CustomSsoProtocolStores = {
    codes: memoryCodes<CustomSsoCodeRecord>((code) => code.clientCode),
    tokens: {
      ...tokens,
      async read(bearer) {
        const record = await tokens.read(bearer);
        return record && { record, remainingSeconds: 300 };
      },
    },
    refreshTokens,
    clientAuthRateLimiter,
  };
  const authorization = createCustomSsoAuthorizationCore(
    {
      kernel,
      clients,
      codeTtlSeconds: 30,
      continuationTtlSeconds: 60,
      redirectUrls: createSsoRedirectUrlValidator({ logger: { warn: unexpected } }),
      admission: { evaluate: unexpected },
    },
    stores.codes,
  );
  const operations = createCustomSsoOperationsCore(
    {
      kernel,
      clients,
      tokenTtlSeconds: 300,
      refreshTokenGraceWindowMs: 0,
      credentials: {
        authenticate: async (clientCode, secret) => (secret === client.clientSecret ? { clientCode } : null),
      },
      projection: createPermittedClientSubjectProjectionService({
        subjectFacts,
        assertPermission: (op, subject) => op.requirePermission(subject),
      }),
    },
    stores,
  );

  const granted = await run((op) =>
    authorization.forOperation(op).authorize({
      clientCode: client.clientCode,
      redirectUrl: redirectUri,
      state: "state",
      codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
      codeChallengeMethod: "S256",
      globalSessionToken,
    }),
  );
  if (granted.kind !== "granted") throw new Error("Expected authorization code");
  const exchange = (verifier = codeVerifier, deliver?: (result: CustomSsoExchangeResult) => never) =>
    run((op) =>
      operations
        .forOperation(op)
        .exchange({ ...client, redirectUri, code: granted.code, codeVerifier: verifier }, deliver),
    );
  const refresh = (refreshToken: string) =>
    run((op) => operations.forOperation(op).refresh({ ...client, refreshToken }));
  const userInfo = (sid: string) => run((op) => operations.forOperation(op).resolveUserInfo(sid, client.clientCode));
  return { exchange, refresh, userInfo, subjectIdentifier };
}

test("SSO checks PKCE before issuing tokens and consumes an invalid attempt", async () => {
  const { exchange } = await fixture();
  expect(await captureRejection(exchange("wrong-verifier".repeat(4)))).toMatchObject({
    consumption: "consumed",
    effect: { kind: "none" },
  });
  expect(await captureRejection(exchange())).toMatchObject({ consumption: "missing" });
});

test("SSO rotates refresh tokens and revokes the new access and refresh tokens on replay", async () => {
  const { exchange, refresh, userInfo, subjectIdentifier } = await fixture();
  const issued = await exchange();
  expect(issued).toMatchObject({ state: "state", subject: { subjectIdentifier, profile: { username: "mei" } } });
  if (!issued.refreshToken) throw new Error("Expected refresh token");
  const rotated = await refresh(issued.refreshToken);
  expect(rotated.sid).not.toBe(issued.sid);
  expect(rotated.refreshToken).not.toBe(issued.refreshToken);
  expect(await userInfo(rotated.sid)).toEqual(issued.subject);
  expect(await captureRejection(refresh(issued.refreshToken))).toMatchObject({
    outcome: "consumed",
    effect: { kind: "replay_family_revoked", status: "revoked" },
  });
  expect(await captureRejection(userInfo(rotated.sid))).toBeInstanceOf(AuthzUnauthorizedError);
  expect(await captureRejection(refresh(rotated.refreshToken))).toMatchObject({ outcome: "missing" });
});

test("reusing an exchanged code revokes its issued credentials", async () => {
  const { exchange, refresh, userInfo } = await fixture();
  const issued = await exchange();
  if (!issued.refreshToken) throw new Error("Expected refresh token");
  expect(await captureRejection(exchange())).toMatchObject({
    consumption: "missing",
    effect: { kind: "replay_token_revoked", status: "removed" },
  });
  expect(await captureRejection(userInfo(issued.sid))).toBeInstanceOf(AuthzUnauthorizedError);
  expect(await captureRejection(refresh(issued.refreshToken))).toMatchObject({ outcome: "missing" });
});

test("delivery failure compensates both tokens after a successful exchange", async () => {
  const { exchange, refresh, userInfo } = await fixture();
  let issued: CustomSsoExchangeResult | undefined;
  const error = await captureRejection(
    exchange(codeVerifier, (result) => {
      issued = result;
      throw new Error("delivery failed");
    }),
  );
  expect(error).toMatchObject({ consumption: "consumed", effect: { kind: "token_compensated", status: "removed" } });
  if (!issued?.refreshToken) throw new Error("Expected an attempted delivery");
  expect(await captureRejection(userInfo(issued.sid))).toBeInstanceOf(AuthzUnauthorizedError);
  expect(await captureRejection(refresh(issued.refreshToken))).toMatchObject({ outcome: "missing" });
});
