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
