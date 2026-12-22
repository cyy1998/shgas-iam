import { expect, mock, test } from "bun:test";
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
test("signs a fresh token on retry and omits absent sid", async () => {
  const signLogoutToken = mock(async (_claims: object) => "jwt");
  const send = mock(async () => 500);
  const attempt = { ...row, sid: null };
  expect(await sendLogout(attempt, { signLogoutToken }, send)).toMatchObject({ status: "pending", delaySeconds: 1 });
  send.mockResolvedValue(200);
  expect(await sendLogout({ ...attempt, attempts: 2 }, { signLogoutToken }, send)).toMatchObject({
    status: "delivered",
  });
  expect(signLogoutToken.mock.calls[0]).not.toEqual(signLogoutToken.mock.calls[1]);
  expect(signLogoutToken.mock.calls[0]).toEqual([
    {
      iss: row.issuer,
      aud: row.clientCode,
      sub: row.subjectIdentifier,
      iat: expect.any(Number),
      jti: expect.any(String),
    },
  ]);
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
