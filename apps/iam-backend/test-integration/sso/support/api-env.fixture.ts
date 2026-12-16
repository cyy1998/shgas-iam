import type { ProcessContext } from "@iam/test-support/process-smoke-harness";
import { createProcessSmokeEnvironment } from "@iam/test-support/process-smoke-harness";

import { ssoSigningKeyJson } from "./sso-testkit";

export function createEntryEnvironment(context: ProcessContext, overrides: NodeJS.ProcessEnv = {}) {
  const { currentJwkJson, previousJwkJson } = ssoSigningKeyJson();
  const origin = `http://${context.hostname}:${context.port}`;
  return createProcessSmokeEnvironment({
    source: process.env,
    temporaryDirectory: context.temporaryDirectory,
    overrides: {
      NODE_ENV: "production",
      IAM_SSO_API_OIDC_CURRENT_JWK_JSON: currentJwkJson,
      IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON: previousJwkJson,
      IAM_SSO_API_OIDC_COOKIE_SECURE: "false",
      IAM_SSO_API_CLIENT_SSO_SECRET_PEPPERS_JSON: JSON.stringify({ v1: "ab".repeat(32) }),
      IAM_SSO_API_DATABASE_URL: "postgresql://iam:password@127.0.0.1:1/iam",
      IAM_SSO_API_REDIS_URL: "redis://127.0.0.1:1/15",
      IAM_SSO_API_PORT: String(context.port),
      IAM_SSO_API_SSO_ORIGIN: origin,
      IAM_SSO_API_LOG_FORMAT: "json",
      ...overrides,
    },
  });
}
