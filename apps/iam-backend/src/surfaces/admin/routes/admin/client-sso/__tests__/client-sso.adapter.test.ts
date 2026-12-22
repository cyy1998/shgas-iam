import { expect, test } from "bun:test";
import { createClientSsoTestFixture, oidc } from "@backend/directory/client/__tests__/client-sso-fixture";
import type { AdminBindings } from "@backend/surfaces/admin/middlewares/admin-bindings";
import { createClientSsoAdapter } from "@backend/surfaces/admin/routes/admin/client-sso/client-sso.adapter";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import { mountAdminRpc, requestAdminMutation } from "@backend/surfaces/admin/testing/admin-rpc";
import { ClientSsoProtocol } from "@iam/contracts-core";
import { Hono } from "hono";

test.each([
  ["protocol", { config: { ...oidc, mode: "gateway" } }],
  [
    "protocol",
    {
      config: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackEndpoints: ["https://portal.example/custom"],
        validRedirectUrls: ["https://portal.example/*"],
        subjectClaims: ["subjectIdentifier"],
        logoutEndpoint: "https://portal.example/logout",
      },
    },
  ],
  ["protocol", { config: oidc, ssoSecret: "forbidden-input" }],
  ["save", { ssoSecret: "forbidden-input", clientSecret: "forbidden-input" }],
] as const)("rejects mixed protocol or secret input through tRPC %s before storage", async (operation, data) => {
  const { service, lockClient } = createClientSsoTestFixture();
  const app = new Hono<AdminBindings>();
  addTestAdminAuthorizationMiddleware(app);
  mountAdminRpc(app, { clientSso: createClientSsoAdapter(service).trpc });
  const procedure = operation === "protocol" ? "admin.clientSso.selectProtocol" : "admin.clientSso.save";
  const response = await requestAdminMutation(app, procedure, { clientCode: "portal", data });
  expect(response.status).toBe(400);
  expect(lockClient).not.toHaveBeenCalled();
});

test("delivers the audited SSO credential with Cache-Control: no-store across single, batch, and JSONL streaming requests", async () => {
  const { service } = createClientSsoTestFixture({ ssoConfig: oidc });
  const app = new Hono<AdminBindings>();
  addTestAdminAuthorizationMiddleware(app);
  mountAdminRpc(app, { clientSso: createClientSsoAdapter(service).trpc });

  for (const [procedure, data] of [
    ["rotateSecret", undefined],
    ["selectProtocol", { config: oidc }],
    ["setEnabled", { enabled: true }],
  ] as const) {
    const response = await requestAdminMutation(app, `admin.clientSso.${procedure}`, { clientCode: "portal", data });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toMatch(/"secret":"[a-zA-Z0-9_-]{43}"/);
  }
  for (const accept of ["application/json", "application/jsonl"]) {
    const response = await app.request("/rpc/admin.clientSso.rotateSecret?batch=1", {
      method: "POST",
      headers: { "content-type": "application/json", "trpc-accept": accept },
      body: JSON.stringify({ 0: { clientCode: "portal" } }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toContain("credentialId");
  }
});
