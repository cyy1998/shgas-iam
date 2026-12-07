import { describe, expect, it } from "bun:test";
import { type ClientSsoConfig, ClientSsoConfigSchema, ClientSsoProtocol } from "../client-sso";

const endpoint = "https://app.example.com/sso/callback";
const config = {
  protocol: ClientSsoProtocol.CustomSso,
  callbackEndpoints: [endpoint, "http://localhost:8000/callback?tenant=local"],
  validRedirectUrls: ["https://app.example.com/home"],
  subjectClaims: ["subjectIdentifier"],
} satisfies ClientSsoConfig;

describe("Custom SSO callback endpoints", () => {
  it("accepts a list of exact endpoints", () => {
    expect(ClientSsoConfigSchema.parse(config)).toEqual(config);
  });

  it.each(
    [
      undefined,
      null,
      [],
      [""],
      ["ftp://app.example.com/cb"],
      ["https://*.example.com/cb"],
      ["https://%2a.example.com/cb"],
      ["https://app.example.com/*"],
      [`${endpoint}#fragment`],
      [`${endpoint}#`],
      [endpoint, endpoint],
      [endpoint, "https://app.example.com:443/sso/callback"],
      ["https://APP.example.com/sso/callback", endpoint],
    ].map((value) => ({ value })),
  )("rejects invalid callback endpoints $value", ({ value }) => {
    expect(ClientSsoConfigSchema.safeParse({ ...config, callbackEndpoints: value }).success).toBe(false);
  });

  it.each([
    { callbackType: "managed" },
    { callbackType: "business" },
    { callbackEndpoint: endpoint },
    { orcas: { enabled: true } },
    { orcas: { enabled: false } },
  ])("rejects retired configuration %j", (legacy) => {
    expect(ClientSsoConfigSchema.safeParse({ ...config, ...legacy }).success).toBe(false);
  });
});
