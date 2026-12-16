import { expect, test } from "bun:test";
import { createClientSsoTestFixture, oidc } from "./client-sso-fixture";

test("rejects mixed protocol fields and invalid redirect schemes before reaching storage", () => {
  const { service, lockClient } = createClientSsoTestFixture();
  const mixed = { ...oidc, callbackEndpoints: ["https://portal.example/custom"] };
  expect(() => service.selectProtocol("portal", mixed)).toThrow();
  expect(() => service.selectProtocol("portal", { ...oidc, redirectUris: ["javascript:alert(1)"] })).toThrow();
  expect(lockClient).not.toHaveBeenCalled();
});

test.each([0, 1.5, 169])("rejects invalid overlap of %s hours before locking", (overlapHours) => {
  const { service, lockClient } = createClientSsoTestFixture();
  expect(() => service.rotateSecret({ clientCode: "portal", overlapHours })).toThrow();
  expect(lockClient).not.toHaveBeenCalled();
});
