import { describe, expect, test } from "bun:test";
import {
  AUDIT_REDACTED_VALUE,
  type AuditDetails,
  normalizeAuditActor,
  redactAuditDetails,
} from "@iam/contracts-directory/audit";

describe("audit actor normalization", () => {
  test("requires user actors to have a user id or username", () => {
    expect(() =>
      normalizeAuditActor({
        actorType: "user",
        actorUserId: null,
        actorUsername: null,
        actorClientCode: null,
        actorSystemKey: null,
      }),
    ).toThrow("user/admin actor requires actorUserId or actorUsername");
  });

  test("clears irrelevant actor identifiers", () => {
    expect(
      normalizeAuditActor({
        actorType: "client",
        actorUserId: 1,
        actorUsername: "admin",
        actorClientCode: "portal",
        actorSystemKey: "job",
      }),
    ).toEqual({
      actorType: "client",
      actorUserId: null,
      actorUsername: null,
      actorClientCode: "portal",
      actorSystemKey: null,
    });
  });
});

describe("audit detail redaction", () => {
  test("redacts sensitive fields recursively and preserves password status and business codes", () => {
    expect(
      redactAuditDetails({
        password: "plain",
        token: "token",
        code: "verification-code",
        passwordChanged: true,
        passwordReset: true,
        before: {
          clientCode: "portal",
          clientSecret: "secret",
          errorCode: "E_BAD_INPUT",
        },
        users: [{ name: "alice", cookie: "sid=1" }],
      }),
    ).toEqual({
      password: AUDIT_REDACTED_VALUE,
      token: AUDIT_REDACTED_VALUE,
      code: AUDIT_REDACTED_VALUE,
      passwordChanged: true,
      passwordReset: true,
      before: {
        clientCode: "portal",
        clientSecret: AUDIT_REDACTED_VALUE,
        errorCode: "E_BAD_INPUT",
      },
      users: [{ name: "alice", cookie: AUDIT_REDACTED_VALUE }],
    });
  });

  test("redacts credential suffixes across naming conventions", () => {
    const credentialKeys = [
      " SsoSecret ",
      "accessSecret",
      "accessToken",
      "newPassword",
      "oldPassword",
      "userPwd",
      "newPasswordHash",
      "old_password_hash",
      "old-password-hash",
      "serviceApiKey",
      "api_key",
      "api-key",
      "privateKey",
      "private_key",
      "private-key",
    ];
    const credentials = Object.fromEntries(credentialKeys.map((key) => [key, "credential"]));
    const redactedCredentials = Object.fromEntries(credentialKeys.map((key) => [key, AUDIT_REDACTED_VALUE]));

    expect(redactAuditDetails({ credentials: [credentials] })).toEqual({
      credentials: [redactedCredentials],
    });
  });

  test("strips prototype keys from audit details and nested objects, including array elements", () => {
    const details: AuditDetails = JSON.parse(`{
      "__proto__": { "polluted": true },
      "constructor": {},
      "prototype": {},
      "outcome": "accepted",
      "nested": { "__proto__": {}, "constructor": {}, "prototype": {}, "count": 1 },
      "items": [{ "__proto__": {}, "constructor": {}, "prototype": {}, "name": "alice" }]
    }`);

    const redacted = redactAuditDetails(details);

    expect(JSON.stringify(redacted)).not.toMatch(/"(?:__proto__|constructor|prototype)":/);
    expect(redacted).toEqual({
      outcome: "accepted",
      nested: { count: 1 },
      items: [{ name: "alice" }],
    });
  });
});
