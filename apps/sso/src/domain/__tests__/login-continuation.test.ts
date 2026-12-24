import { describe, expect, it } from "vitest";
import { parseLoginContinuation } from "../login-continuation";

describe("parseLoginContinuation", () => {
  const handle = `a-_${"z".repeat(40)}`;

  it.each([
    ["oidcReturn", "oidc"],
    ["ssoReturn", "custom_sso"],
  ])("accepts a 43-character opaque %s handle", (parameter, protocol) => {
    expect(parseLoginContinuation(`?${parameter}=${handle}`)).toEqual({
      kind: "ready",
      continuation: { protocol, handle },
    });
  });

  it.each([
    "",
    "?client=iam-admin&redirectUrl=https%3A%2F%2Fexample.test",
    "?oidcReturn=",
    "?ssoReturn=",
    `?oidcReturn=${handle}&ssoReturn=${handle}`,
    `?oidcReturn=${handle}&oidcReturn=${handle}`,
    `?ssoReturn=${handle}&ssoReturn=`,
    `?oidcReturn=&ssoReturn=${handle}`,
    `?oidcReturn=${handle}&ssoReturn=`,
  ])("rejects an unsafe entry %s", (search) => {
    expect(parseLoginContinuation(search)).toEqual({ kind: "unsafe" });
  });

  it.each(["oidcReturn", "ssoReturn"])("rejects malformed %s handles", (parameter) => {
    for (const invalid of [handle.slice(1), `${handle}x`, `.${handle.slice(1)}`, `iam_or_${handle}`]) {
      expect(parseLoginContinuation(`?${parameter}=${invalid}`)).toEqual({ kind: "invalid" });
    }
  });
});
