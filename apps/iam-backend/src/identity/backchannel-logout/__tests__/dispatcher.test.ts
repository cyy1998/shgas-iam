import { expect, mock, spyOn, test } from "bun:test";
import { createOidcSigningKeys } from "@backend/platform/runtime/oidc-signing";
import { signingKeys, verifySignedLogoutToken } from "@backend/protocols/oidc/testing/signing";
import { sendLogout } from "../internal/dispatcher";
import { LogoutDestinationRejected } from "../internal/ssrf";

const row = {
  issuer: "https://issuer.example",
  clientCode: "rp",
  subjectIdentifier: "subject",
  sid: "sid",
  backchannelLogoutUri: "https://rp.example",
  attempts: 1,
  maxAttempts: 6,
};
const signer = { signLogoutToken: async () => "jwt" };

test.each([200, 204])("accepts HTTP %i", async (status) => {
  expect(await sendLogout(row, signer, async () => status)).toEqual({
    status: "delivered",
    lastHttpStatus: status,
    lastError: null,
  });
});
test("400 and policy errors are permanent", async () => {
  expect(await sendLogout(row, signer, async () => 400)).toEqual({
    status: "failed",
    lastHttpStatus: 400,
    lastError: "http_400",
  });
  expect(
    await sendLogout(row, signer, async () => {
      throw new LogoutDestinationRejected();
    }),
  ).toEqual({ status: "failed", lastHttpStatus: null, lastError: "destination_rejected" });
});
test("delivers a fresh signed token on retry after expiry and omits absent sid", async () => {
  const keys = createOidcSigningKeys({ currentJwkJson: signingKeys() });
  const { keys: publicKeys } = keys.jwks();
  const send = mock(async (_uri: string, _token: string) => 500);
  const attempt = { ...row, sid: null };
  const now = 1_800_000_000;
  using clock = spyOn(Date, "now").mockReturnValue(now * 1000);
  expect(await sendLogout(attempt, keys, send)).toMatchObject({ status: "pending", delaySeconds: 1 });
  const token = send.mock.calls[0]?.[1] ?? "";
  const first = verifySignedLogoutToken(token, publicKeys, now);
  expect(first).toEqual({
    iss: row.issuer,
    aud: row.clientCode,
    sub: row.subjectIdentifier,
    iat: now,
    exp: now + 120,
    jti: expect.any(String),
    events: { "http://schemas.openid.net/event/backchannel-logout": {} },
  });

  const retryAt = now + 300;
  clock.mockReturnValue(retryAt * 1000);
  expect(() => verifySignedLogoutToken(token, publicKeys, retryAt)).toThrow();
  send.mockResolvedValue(200);
  expect(await sendLogout({ ...attempt, attempts: 2 }, keys, send)).toMatchObject({ status: "delivered" });
  const retry = verifySignedLogoutToken(send.mock.calls[1]?.[1] ?? "", publicKeys, retryAt);
  expect(retry).toEqual({ ...first, iat: retryAt, exp: retryAt + 120, jti: expect.any(String) });
  expect(retry.jti).not.toBe(first.jti);
});
test.each([302, 429, 500, 503])("backs off HTTP %i through exhaustion", async (status) => {
  const results = await Promise.all(
    [1, 2, 3, 4, 5, 6].map((attempts) => sendLogout({ ...row, attempts }, signer, async () => status)),
  );
  expect(results.map((result) => (result.status === "pending" ? result.delaySeconds : result.status))).toEqual([
    1,
    5,
    15,
    60,
    300,
    "failed",
  ]);
});
test("does not persist sensitive network errors", async () => {
  expect(
    await sendLogout(row, signer, async () => {
      throw new Error("sensitive");
    }),
  ).toEqual({ status: "pending", lastHttpStatus: null, lastError: "delivery_error", delaySeconds: 1 });
});
