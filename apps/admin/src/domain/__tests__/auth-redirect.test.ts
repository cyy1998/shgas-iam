import { describe, expect, it } from "vitest";
import { buildLoginRedirectUrl, buildLogoutRedirectUrl } from "../auth-redirect";

describe("admin auth URL helpers", () => {
  it("keeps the strict redirect stable and carries query/hash in state", () => {
    const authorizeUrl = new URL(
      buildLoginRedirectUrl("http://localhost:8001/iam-admin/users?tab=启用#details"),
      "http://localhost:8001",
    );

    expect(authorizeUrl.searchParams.get("redirectUrl")).toBe("http://localhost:8001/iam-admin/users");
    expect(authorizeUrl.searchParams.get("state")).toBe(
      "iam-first-party-navigation:v1:?tab=%E5%90%AF%E7%94%A8#details",
    );
  });

  it("builds logout URL from the first admin base path segment", () => {
    expect(
      buildLogoutRedirectUrl({
        origin: "http://localhost:8001",
        pathname: "/iam-admin/users",
      }),
    ).toBe("/sso/logout?redirectUrl=http%3A%2F%2Flocalhost%3A8001%2Fiam-admin");
  });

  it("uses an ampersand when logout URL already contains query params", () => {
    expect(
      buildLogoutRedirectUrl(
        {
          origin: "http://localhost:8001",
          pathname: "/iam-admin/users",
        },
        "/sso/logout?from=admin",
      ),
    ).toBe("/sso/logout?from=admin&redirectUrl=http%3A%2F%2Flocalhost%3A8001%2Fiam-admin");
  });
});
