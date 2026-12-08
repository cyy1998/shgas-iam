import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { parseHttpBasicAuthHeader } from "../basic-auth";

function basic(value: string): string {
  return `Basic ${Buffer.from(value).toString("base64")}`;
}

test("accepts Unicode credentials, a case-insensitive scheme and colons in the password", () => {
  expect(parseHttpBasicAuthHeader(basic("应用:密钥:é").replace("Basic", "bAsIc"))).toEqual({
    username: "应用",
    password: "密钥:é",
  });
});

test("decodes form credentials only for the requested components", () => {
  const header = basic("%E5%BA%94%E7%94%A8+code%3A:literal%2B+secret%3A");
  expect(parseHttpBasicAuthHeader(header)).toEqual({
    username: "%E5%BA%94%E7%94%A8+code%3A",
    password: "literal%2B+secret%3A",
  });
  expect(parseHttpBasicAuthHeader(header, { formDecodeUsername: true })).toEqual({
    username: "应用 code:",
    password: "literal%2B+secret%3A",
  });
  expect(parseHttpBasicAuthHeader(header, { formDecodePassword: true })).toEqual({
    username: "%E5%BA%94%E7%94%A8+code%3A",
    password: "literal+ secret:",
  });
});

test.each([
  ["a different scheme", "Bearer YTph"],
  ["extra separator whitespace", "Basic  YTph"],
  ["base64url alphabet", "Basic YTph____"],
  ["missing padding", "Basic YTpiYg"],
  ["non-canonical padding bits", "Basic YTpiYh=="],
  ["invalid UTF-8", `Basic ${Buffer.from([0xff, 0x3a, 0x61]).toString("base64")}`],
  ["missing colon", basic("username")],
  ["empty username", basic(":password")],
  ["empty password", basic("username:")],
  ["a raw control character", basic("user\x00name:password")],
  ["a raw DEL character", basic("username:pass\x7Fword")],
])("rejects %s", (_description, header) => {
  expect(parseHttpBasicAuthHeader(header)).toBeNull();
});

test.each(["username:bad%ZZ", "user%0Dname:password", "username:pass%7Fword"])(
  "rejects malformed form encoding or decoded control characters",
  (credentials) => {
    expect(
      parseHttpBasicAuthHeader(basic(credentials), { formDecodeUsername: true, formDecodePassword: true }),
    ).toBeNull();
  },
);
