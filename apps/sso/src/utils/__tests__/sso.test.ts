import { describe, expect, it } from "vitest";
import { buildLogoutUrl } from "../sso";

describe("sso navigation helpers", () => {
  it("builds an encoded logout URL", () => {
    const cfg = {
      authorizationEndpoint: "/sso/authorize",
      logoutEndpoint: "/sso/logout",
    };
    const redirectUrl = "http://example.test/iam-admin/users?tab=启用";

    expect(buildLogoutUrl(cfg, redirectUrl, "iam admin")).toBe(
      "/sso/logout?redirectUrl=http%3A%2F%2Fexample.test%2Fiam-admin%2Fusers%3Ftab%3D%E5%90%AF%E7%94%A8&client=iam%20admin",
    );
  });

  it("omits empty redirectUrl and client parameters when building logout urls", () => {
    const cfg = {
      authorizationEndpoint: "/sso/authorize",
      logoutEndpoint: "/sso/logout",
    };

    expect(buildLogoutUrl(cfg, "", "")).toBe("/sso/logout");
    expect(buildLogoutUrl(cfg, "https://iam.example/portal/home", "")).toBe(
      "/sso/logout?redirectUrl=https%3A%2F%2Fiam.example%2Fportal%2Fhome",
    );
    expect(buildLogoutUrl(cfg, "", "business")).toBe("/sso/logout?client=business");
  });
});
