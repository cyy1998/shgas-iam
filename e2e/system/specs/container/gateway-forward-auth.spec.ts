import { Buffer } from "node:buffer";
import { expect } from "@playwright/test";
import { loginToAdmin } from "../../src/journeys/admin-client-journey.ts";
import { test } from "../../src/runtime/e2e-test.ts";

test("APISIX denies anonymous requests and forwards authenticated identity to the protected upstream", async ({
  page,
  runtime,
}) => {
  const { origin, adminPassword, references } = runtime;
  const { adminClientCode, adminSubjectIdentifier, adminUsername } = references;
  const protectedUrl = new URL("/e2e/protected", origin).href;
  const headers = { Client: adminClientCode };

  const denied = await page.request.get(protectedUrl, { headers });
  expect(denied.status()).toBe(401);

  await loginToAdmin({ adminPassword, adminUsername, origin, page });
  const allowed = await page.request.get(protectedUrl, { headers });
  expect(allowed.status()).toBe(200);
  const { userInfo } = await allowed.json();
  expect(userInfo).toEqual(expect.any(String));
  const identity: unknown = JSON.parse(Buffer.from(userInfo, "base64").toString("utf8"));
  expect(identity).toMatchObject({ version: 1, subjectIdentifier: adminSubjectIdentifier, username: adminUsername });
});

test("APISIX verifies the calling service, replaces forged identity and strips its API key", async ({
  request,
  runtime,
}) => {
  const url = new URL("/e2e/internal", runtime.internalOrigin).href;
  const forged = Buffer.from(JSON.stringify({ version: 1, clientCode: "iam", clientName: "IAM" })).toString("base64");
  const forgedHeaders = { "X-Client-Info": forged, X_Client_Info: forged };

  for (const headers of [forgedHeaders, { ...forgedHeaders, apikey: "invalid" }]) {
    const denied = await request.get(url, { headers });
    expect(denied.status()).toBe(401);
    expect(denied.headers()["cache-control"]).toBe("no-store");
  }

  const headers = { ...forgedHeaders, apikey: runtime.internalApiKey };
  const allowed = await request.get(url, { headers });
  expect(allowed.status()).toBe(200);
  const { clientInfo, hasUnderscoreClientInfo, hasApiKey } = await allowed.json();
  expect(hasApiKey).toBe(false);
  expect(hasUnderscoreClientInfo).toBe(false);
  expect(JSON.parse(Buffer.from(clientInfo, "base64").toString("utf8"))).toEqual({
    version: 1,
    clientCode: runtime.references.internalClientCode,
    clientName: `E2E Internal Client ${runtime.references.runId}`,
  });

  const forbidden = await request.get(`${url}-restricted`, { headers });
  expect(forbidden.status()).toBe(403);
  expect(await forbidden.json()).toMatchObject({ code: "COMMON.FORBIDDEN" });
  expect(forbidden.headers()["cache-control"]).toBe("no-store");
});
