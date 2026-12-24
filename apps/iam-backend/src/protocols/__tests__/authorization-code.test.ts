import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { type CodeRow, digest } from "@backend/identity/session-kernel/postgres";
import { opaqueAuthorizationCode, parseAuthorizationCode, parseCodeRow } from "../authorization-code";
import { issuer, redirectUri } from "../oidc/testing/authorization";
import { codeRecordSchema } from "../oidc/wire";

const codeId = `Az0-_${"a".repeat(38)}`;
const code = opaqueAuthorizationCode(codeId);

test("parses the code ID and hashes the full authorization code", () => {
  expect(code).toBe(`ac_${codeId}`);
  expect(parseAuthorizationCode(code)).toEqual({ codeId, codeDigest: digest(code) });
});

test("a consistent OIDC row must still belong to the requesting client and issuer", () => {
  const binding = { protocol: "oidc", userSessionId: randomUUID(), clientSessionId: randomUUID(), issuer } as const;
  const row: CodeRow = {
    ...binding,
    clientCode: "rp",
    codeDigest: digest(code),
    issuedAt: new Date(1000),
    expiresAt: new Date(31000),
    consumedAt: new Date(2000),
    issuedTokenDigest: null,
    issuedRefreshFamilyId: null,
    payload: {
      ...binding,
      version: 1,
      clientId: "rp",
      issuedAt: 1000,
      expiresAt: 31000,
      redirectUri,
      scope: "openid",
      responseMode: "query",
      prompt: "",
    },
  };
  const key = { clientCode: "rp", expectedIssuer: issuer };
  expect(parseCodeRow(row, codeId, codeRecordSchema, key).kind).toBe("valid");
  expect(parseCodeRow(row, codeId, codeRecordSchema, { ...key, clientCode: "other" }).kind).toBe("mismatch");
  expect(parseCodeRow(row, codeId, codeRecordSchema, { ...key, expectedIssuer: "https://peer.example" }).kind).toBe(
    "mismatch",
  );
});

test("rejects legacy and malformed authorization codes", () => {
  for (const invalid of [
    `${codeId}.00000000-0000-4000-8000-000000000001.00000000-0000-4000-8000-000000000002`,
    codeId,
    code.slice(0, -1),
    `${code}x`,
    `tr_${codeId}`,
    code.replace("-", "+"),
    code.replace("A", "/"),
    `${code}\n`,
  ]) {
    expect(parseAuthorizationCode(invalid)).toBeNull();
  }
});
