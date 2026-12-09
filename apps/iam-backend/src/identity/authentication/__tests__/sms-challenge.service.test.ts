import { expect, mock, test } from "bun:test";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { createSmsChallengeService } from "../sms-challenge";

const scope = { purpose: "wechat_bind", userId: 1, phone: "13800000000", requestId: "request-a" } as const;

function fixture() {
  const evalCommand = mock(async () => {
    throw new Error("raw Redis command includes confidential arguments");
  });
  const sendVerificationMessage = mock(async () => true);
  const service = createSmsChallengeService({
    redis: { eval: evalCommand },
    sender: { sendVerificationMessage },
    readPolicy: async () => SYSTEM_CONFIG_DEFAULTS.sms_challenge,
    config: {
      maxConcurrentSends: 32,
      activeKeyVersion: "test",
      peppersByVersion: new Map([["test", Buffer.alloc(32, 1)]]),
    },
  });
  return { service, evalCommand, sendVerificationMessage };
}

test("rejects an invalid WeCom deadline before touching Redis or the gateway", async () => {
  const f = fixture();
  const [result] = await Promise.allSettled([f.service.issue(scope, Number.NaN)]);
  expect(result).toMatchObject({ status: "rejected", reason: { code: "SMS.CHALLENGE_EXPIRED" } });
  expect(f.evalCommand).not.toHaveBeenCalled();
  expect(f.sendVerificationMessage).not.toHaveBeenCalled();
});

test("Redis failures refuse issuing and consuming without disclosing command arguments", async () => {
  const f = fixture();
  const results = await Promise.allSettled([
    f.service.issue(scope, Date.now() + 30_000),
    f.service.consume(scope, "004217"),
  ]);
  for (const result of results) {
    expect(result).toMatchObject({ status: "rejected", reason: { code: "SMS.UNAVAILABLE" } });
    if (result.status === "rejected") {
      expect(String(result.reason)).not.toContain("confidential arguments");
      expect(result.reason.cause).toBeUndefined();
    }
  }
  expect(f.sendVerificationMessage).not.toHaveBeenCalled();
});
