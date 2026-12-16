import { expect, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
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

test("OIDC logout verifies a signed sid, accepts legacy hints, and rejects empty sids", async () => {
  const keys = createOidcSigningKeys({ currentJwkJson: signingKeys("current") });
  const claims = { iss: "https://iam.example/oidc", aud: "rp", sub: "subject", exp: 1, iat: 0 };
  const hint = { clientId: claims.aud, subjectIdentifier: claims.sub };
  const verify = async (extra: Record<string, string>) =>
    keys.verifyLogoutHint(await keys.sign({ ...claims, ...extra }), claims.iss);
  expect(await verify({})).toStrictEqual(hint);
  expect(await verify({ sid: "session" })).toStrictEqual({ ...hint, sid: "session" });
  expect(await captureRejection(verify({ sid: "" }))).toBeInstanceOf(Error);
});
