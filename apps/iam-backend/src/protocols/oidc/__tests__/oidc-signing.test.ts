import { expect, test } from "bun:test";
import { createOidcSigningKeys, OidcSigningKeyConfigurationError } from "../signing";
import { signingKeys } from "../testing/signing";

test("OIDC signing rejects public-only or duplicate-kid configuration and supports current-only", () => {
  const current = signingKeys("one");
  const signer = createOidcSigningKeys({ currentJwkJson: current });
  expect(signer.jwks().keys).toHaveLength(1);
  expect(() => createOidcSigningKeys({ currentJwkJson: current, previousJwkJson: current })).toThrow(
    OidcSigningKeyConfigurationError,
  );
  expect(() => createOidcSigningKeys({ currentJwkJson: JSON.stringify(signer.jwks().keys[0]) })).toThrow(
    OidcSigningKeyConfigurationError,
  );
});
