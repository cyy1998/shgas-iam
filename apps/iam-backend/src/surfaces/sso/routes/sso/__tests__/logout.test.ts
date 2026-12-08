import { expect, mock, test } from "bun:test";
import {
  type ClientSnapshotReader,
  ClientSnapshotUnavailableError,
  type ClientSnapshotValue,
} from "@backend/identity/client-snapshot";
import { createRouter } from "@backend/platform/http/core/create-router";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { createLogger } from "@backend/platform/runtime/logger";
import { createSsoRedirectUrlValidator } from "@backend/protocols/custom-sso/sso";
import { AuthErrorCode } from "@iam/contracts-auth";
import { ClientSsoProtocol, ClientStatus, OidcClientType, OidcScope, SubjectClaim } from "@iam/contracts-core";
import { createLogoutHandler } from "../sso.handlers";
import { logout as logoutRoute } from "../sso.routes";

const customClient: ClientSnapshotValue = {
  clientCode: "business",
  clientName: "Business",
  status: ClientStatus.Enable,
  ssoEnabled: true,
  ssoConfig: {
    protocol: ClientSsoProtocol.CustomSso,
    callbackEndpoints: ["https://app.example/callback"],
    validRedirectUrls: ["https://business.example/return/*"],
    subjectClaims: [SubjectClaim.SubjectIdentifier],
  },
  admissionEnabled: false,
  admissionFilter: null,
};
const oidcClient: ClientSnapshotValue = {
  ...customClient,
  clientCode: "oidc",
  clientName: "OIDC",
  ssoConfig: {
    protocol: ClientSsoProtocol.Oidc,
    clientType: OidcClientType.Public,
    redirectUris: ["https://rp.example/callback"],
    postLogoutRedirectUris: ["https://rp.example/logout?after=yes"],
    allowedScopes: [OidcScope.OpenId],
  },
};

function fixture(
  options: {
    acquire?: ClientSnapshotReader["acquire"];
    listEnabledSsoRedirectTargets?: () => Promise<readonly ClientSnapshotValue[]>;
  } = {},
) {
  const logout = mock(async (_token: string | undefined, _allowApplicationToken: boolean) => true);
  const acquire = mock<ClientSnapshotReader["acquire"]>(
    options.acquire ??
      (async (code) => {
        const value = [customClient, oidcClient].find((entry) => entry.clientCode === code);
        return value ? { kind: "present", value } : { kind: "absent" };
      }),
  );
  const listEnabledSsoRedirectTargets = mock(
    options.listEnabledSsoRedirectTargets ?? (async () => [customClient, oidcClient]),
  );
  const logger = createLogger({ nodeEnv: "test", logLevel: "silent" });
  const app = createRouter();
  app.onError(createErrorHandler(logger));
  const deps = {
    config: {
      loginEndpoint: "/portal/login",
      managedOrigins: ["https://iam.example"],
      projectionRetryAfterSeconds: 7,
      cookieSecure: true,
    },
    logout,
    clients: { acquire },
    redirectUrls: createSsoRedirectUrlValidator({ logger }),
    listEnabledSsoRedirectTargets,
  };
  app.openapi(logoutRoute, createLogoutHandler(deps));
  return {
    logout,
    acquire,
    listEnabledSsoRedirectTargets,
    request: (query: { client?: string; redirectUrl?: string; token?: string } = {}, headers?: HeadersInit) =>
      app.request(`/logout?${new URLSearchParams(query)}`, { headers }),
  };
}

test.each([
  [undefined, "/portal/login"],
  ["/admin", "/admin"],
  ["https://iam.example/portal/login", "https://iam.example/portal/login"],
])("logout accepts %s without a redirect configuration lookup", async (redirectUrl, location) => {
  const f = fixture();
  const response = await f.request(
    { ...(redirectUrl === undefined ? {} : { redirectUrl }), client: "missing", token: "application-token" },
    { Cookie: "global_session=root-token" },
  );
  expect(response.status).toBe(302);
  expect(response.headers.get("Location")).toBe(location);
  const [cookie] = response.headers.getSetCookie();
  expect(cookie).toContain("Max-Age=0");
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("SameSite=Lax");
  expect(cookie).toContain("; Secure");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Pragma")).toBe("no-cache");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(f.logout).toHaveBeenCalledWith("root-token", false);
  expect(f.acquire).not.toHaveBeenCalled();
  expect(f.listEnabledSsoRedirectTargets).not.toHaveBeenCalled();
});

test.each([
  ["business", "https://business.example/return/done?keep=yes"],
  ["oidc", "https://rp.example/logout?after=yes"],
])("logout accepts the registered target for %s with or without client", async (client, redirectUrl) => {
  const scoped = fixture();
  const response = await scoped.request({ client, redirectUrl, token: "application-token" });
  expect(response.status).toBe(302);
  expect(response.headers.get("Location")).toBe(redirectUrl);
  expect(scoped.logout).toHaveBeenCalledWith("application-token", true);
  expect(scoped.acquire).toHaveBeenCalledWith(client);
  expect(scoped.listEnabledSsoRedirectTargets).not.toHaveBeenCalled();

  const unscoped = fixture();
  const legacy = await unscoped.request({ redirectUrl });
  expect(legacy.status).toBe(302);
  expect(legacy.headers.get("Location")).toBe(redirectUrl);
  expect(unscoped.acquire).not.toHaveBeenCalled();
  expect(unscoped.listEnabledSsoRedirectTargets).toHaveBeenCalledTimes(1);
});

test.each([
  "javascript:alert(1)",
  "//external.example/",
  "https://user:pass@iam.example/",
  "https://@iam.example/",
  "https://iam.example/\n",
  "https://[",
])("logout rejects unsafe target %s before lookup and session revocation", async (redirectUrl) => {
  const f = fixture();
  const response = await f.request({ redirectUrl }, { Cookie: "global_session=root-token" });
  await expectInvalidRedirect(response);
  expect(f.acquire).not.toHaveBeenCalled();
  expect(f.listEnabledSsoRedirectTargets).not.toHaveBeenCalled();
  expect(f.logout).not.toHaveBeenCalled();
});

test.each([
  { redirectUrl: "https://external.example/" },
  { redirectUrl: "https://iam.internal/portal/login" },
  { client: "missing", redirectUrl: "https://business.example/return/done" },
  { client: "business", redirectUrl: "https://rp.example/logout?after=yes" },
  { client: "oidc", redirectUrl: "https://rp.example:443/logout?after=yes" },
  { redirectUrl: "https://rp.example/callback" },
])("logout rejects unregistered targets and never revokes the session", async (query) => {
  const f = fixture();
  const response = await f.request(query, { Cookie: "global_session=root-token" });
  await expectInvalidRedirect(response);
  if ("client" in query) expect(f.listEnabledSsoRedirectTargets).not.toHaveBeenCalled();
  expect(f.logout).not.toHaveBeenCalled();
});

test("logout accepts a registered Maintenance target with or without client", async () => {
  const value = { ...customClient, status: ClientStatus.Maintenance };
  const f = fixture({
    acquire: async () => ({ kind: "present", value }),
    listEnabledSsoRedirectTargets: async () => [value],
  });
  const redirectUrl = "https://business.example/return/done";
  for (const query of [{ client: value.clientCode, redirectUrl }, { redirectUrl }]) {
    const response = await f.request(query);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(redirectUrl);
  }
});

test.each([{ status: ClientStatus.Disable }, { ssoEnabled: false }])(
  "logout rejects an ineligible Client snapshot with %j",
  async (patch) => {
    const f = fixture({ acquire: async () => ({ kind: "present", value: { ...customClient, ...patch } }) });
    const response = await f.request({ client: "business", redirectUrl: "https://business.example/return/done" });
    await expectInvalidRedirect(response);
    expect(f.logout).not.toHaveBeenCalled();
  },
);

test("logout returns the retry delay and preserves the session when acquiring a Client snapshot fails", async () => {
  const f = fixture({
    acquire: async () => {
      throw new ClientSnapshotUnavailableError();
    },
  });
  const response = await f.request(
    { client: "business", redirectUrl: "https://business.example/return/done" },
    { Cookie: "global_session=root-token" },
  );
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("7");
  expect(response.headers.get("Set-Cookie")).toBeNull();
  expect(f.logout).not.toHaveBeenCalled();
});

test("logout returns the retry delay and preserves the session when querying the registry fails", async () => {
  const f = fixture({
    listEnabledSsoRedirectTargets: async () => {
      throw new Error("Database unavailable");
    },
  });
  const response = await f.request(
    { redirectUrl: "https://business.example/return/done" },
    { Cookie: "global_session=root-token" },
  );
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("7");
  expect(response.headers.get("Set-Cookie")).toBeNull();
  expect(f.logout).not.toHaveBeenCalled();
});

test("logout treats blank redirectUrl and client query values as omitted for legacy callers", async () => {
  const f = fixture();

  const blankBoth = await f.request({ redirectUrl: "", client: "" }, { Cookie: "global_session=root-token" });
  expect(blankBoth.status).toBe(302);
  expect(blankBoth.headers.get("Location")).toBe("/portal/login");

  const blankClient = await f.request(
    { redirectUrl: "https://business.example/return/done", client: "" },
    { Cookie: "global_session=root-token" },
  );
  expect(blankClient.status).toBe(302);
  expect(blankClient.headers.get("Location")).toBe("https://business.example/return/done");
  expect(f.acquire).not.toHaveBeenCalled();
  expect(f.listEnabledSsoRedirectTargets).toHaveBeenCalledTimes(1);

  const blankRedirectWithClient = await f.request(
    { redirectUrl: "", client: "business" },
    { Cookie: "global_session=root-token" },
  );
  expect(blankRedirectWithClient.status).toBe(302);
  expect(blankRedirectWithClient.headers.get("Location")).toBe("/portal/login");
});

test("logout preserves percent-encoded query parameters and explicit empty query/fragment delimiters on root-relative paths", async () => {
  const f = fixture();
  for (const [input, expected] of [
    ["/资料?label=a%2Bb", "/%E8%B5%84%E6%96%99?label=a%2Bb"],
    ["/portal/home#", "/portal/home#"],
    ["/portal/home?", "/portal/home?"],
  ] as const) {
    const response = await f.request({ redirectUrl: input }, { Cookie: "global_session=root-token" });
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(expected);
  }
});

async function expectInvalidRedirect(response: Response) {
  expect(response.status).toBe(400);
  const body = await response.json();
  expect(body).toMatchObject({ code: AuthErrorCode.InvalidRedirectUri });
  expect(response.headers.get("Location")).toBeNull();
  expect(response.headers.get("Set-Cookie")).toBeNull();
}
