import { expect, test } from "bun:test";
import { createClientSsoTestFixture, oidc } from "@backend/directory/client/__tests__/client-sso-fixture";
import { createClientSsoAdapter } from "@backend/surfaces/admin/routes/admin/client-sso/client-sso.adapter";
import { addTestAdminAuthorizationMiddleware } from "@backend/surfaces/admin/testing/admin-authorization";
import { mountAdminRpc, requestAdminMutation } from "@backend/surfaces/admin/testing/admin-rpc";
import { ClientSsoCallbackType, ClientSsoProtocol } from "@iam/contracts-core";
import { Hono } from "hono";

test.each([
  ["protocol", { config: { ...oidc, mode: "gateway" } }],
  [
    "protocol",
    {
      config: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackType: ClientSsoCallbackType.Business,
        callbackEndpoint: "https://portal.example/custom",
        validRedirectUrls: ["https://portal.example/*"],
        subjectClaims: ["subjectIdentifier"],
        logoutEndpoint: "https://portal.example/logout",
      },
    },
  ],
  ["protocol", { config: oidc, ssoSecret: "forbidden-input" }],
  ["save", { ssoSecret: "forbidden-input", clientSecret: "forbidden-input" }],
] as const)("rejects mixed protocol or secret input through tRPC %s before storage", async (operation, data) => {
  const { service, client } = createClientSsoTestFixture();
  const app = new Hono();
  addTestAdminAuthorizationMiddleware(app);
  mountAdminRpc(app, { clientSso: createClientSsoAdapter(service).trpc });
  const procedure = operation === "protocol" ? "admin.clientSso.selectProtocol" : "admin.clientSso.save";
  const response = await requestAdminMutation(app, procedure, { clientCode: "portal", data });
  expect(response.status).toBe(400);
  expect(client.lock).not.toHaveBeenCalled();
});
