import { expect, test } from "bun:test";
import { digest } from "@backend/identity/session-kernel/postgres";
import { opaqueAuthorizationCode, parseAuthorizationCode } from "../authorization-code";

const codeId = `Az0-_${"a".repeat(38)}`;
const code = opaqueAuthorizationCode(codeId);

test("parses the code ID and hashes the full authorization code", () => {
  expect(code).toBe(`ac_${codeId}`);
  expect(parseAuthorizationCode(code)).toEqual({ codeId, codeDigest: digest(code) });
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
