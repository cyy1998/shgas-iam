import { expect, test } from "bun:test";
import { belongsToScopeIdentity } from "../domain/manifest";
import { resolveScopeCapabilities } from "../domain/scope-policy";

test.each(["iam", "iam-admin", "other"])("scope capabilities for %s", (app) => {
  const scope = { env: "test", app };
  expect(resolveScopeCapabilities(scope)).toEqual({
    canManagePluginMetadata: app === "iam",
    canPublishCrossClientSsoCallbacks: app === "iam",
    enforcesIamLoggingPolicy: app === "iam",
  });
  expect(belongsToScopeIdentity("plugin_metadata", "opentelemetry", scope)).toBe(app === "iam");
});

test.each([
  ["services", "other.test", "other.api.test"],
  ["consumers", "other_user_test", "other__test"],
  ["upstreams", "other.api.test", "other..test"],
  ["plugin_configs", "other.auth.test", "another.auth.test"],
  ["routes", "other.read.test", "other.read.pretest"],
  ["ssls", "other.cert.test", "other_cert_test"],
] as const)("detects %s identities without labels", (kind, matching, unrelated) => {
  const scope = { app: "other", env: "test" };
  expect(belongsToScopeIdentity(kind, matching, scope)).toBe(true);
  expect(belongsToScopeIdentity(kind, unrelated, scope)).toBe(false);
});
