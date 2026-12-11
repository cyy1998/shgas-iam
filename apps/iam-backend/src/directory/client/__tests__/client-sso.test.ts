import { expect, test } from "bun:test";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { createClientSsoTestFixture, credential, oidc } from "./client-sso-fixture";

test("rejects mixed protocol fields and invalid redirect schemes before reaching storage", () => {
  const { service, lockClient } = createClientSsoTestFixture();
  const mixed = { ...oidc, callbackEndpoints: ["https://portal.example/custom"] };
  expect(() => service.selectProtocol("portal", mixed)).toThrow();
  expect(() => service.selectProtocol("portal", { ...oidc, redirectUris: ["javascript:alert(1)"] })).toThrow();
  expect(lockClient).not.toHaveBeenCalled();
});

test("withholds the secret and its storage diagnostics when the audit fails", async () => {
  const { service, recordAuditLog } = createClientSsoTestFixture({
    ssoSecret: credential.secret,
    ssoCredentialId: credential.id,
    ssoSecretUpdatedAt: credential.updatedAt,
  });
  recordAuditLog.mockRejectedValueOnce(new Error(credential.secret));

  const error = await captureRejection(service.readSecret("portal"));

  expect(error).toHaveProperty("code", DirectoryErrorCode.AdminClientSecretReadAuditFailed);
  expect(error).not.toHaveProperty("cause");
  expect(String(error)).not.toContain(credential.secret);
});
