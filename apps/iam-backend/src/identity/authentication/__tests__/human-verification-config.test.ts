import { expect, mock, test } from "bun:test";
import { AuthErrorCode } from "@iam/contracts-auth";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { createHumanVerification, HumanVerificationAction } from "../human-verification";
import { createImageCaptchaService } from "../internal/human-verification/image-captcha.service";

test("image CAPTCHA uses the configured challenge, ticket and proof lifetimes and limits issuance by IP", async () => {
  let now = 100_000;
  const redis = {
    eval: mock(async (_script: string, _keyCount: number, ..._args: Array<string | number>) => 0),
  };
  const captcha = createImageCaptchaService({
    redis,
    clock: { now: () => now },
    readConfig: async () => ({ ...SYSTEM_CONFIG_DEFAULTS.human_verification, imageCaptchaIpRateLimit: 3 }),
    secret: "test-captcha-key",
    challengeTtlMs: 1500,
    ticketTtlMs: 2000,
    proofTtlMs: 3000,
    render: () => ({ imageBase64: "test-image", answer: "AB12" }),
  });
  const ticket = await captcha.issueTicket(HumanVerificationAction.PasswordLogin, { subject: "test-user" });
  if (!ticket) throw new Error("Expected an image CAPTCHA ticket");

  redis.eval.mockResolvedValueOnce(2500);
  const failure = await captureRejection(captcha.createChallenge(ticket, "192.0.2.1"));
  expect(failure).toMatchObject({ code: AuthErrorCode.ImageCaptchaCooldown, retryAfterSeconds: 3 });
  expect(redis.eval.mock.calls[0]?.slice(4, 6)).toEqual([3, 60_000]);

  redis.eval.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
  const challenge = await captcha.createChallenge(ticket, "192.0.2.2");
  expect(challenge.imageBase64).toBe("test-image");
  expect(redis.eval.mock.calls[2]?.at(-1)).toBe(1500);

  redis.eval.mockResolvedValueOnce(0).mockResolvedValueOnce(2);
  const answer = await captcha.verifyAnswer(ticket, challenge.challengeId, "AB12", "192.0.2.2");
  expect(answer).toMatchObject({ result: "verified", proof: expect.any(String) });
  expect(redis.eval.mock.calls[4]?.slice(-2)).toEqual([3000, 2000]);

  now += 2000;
  const expired = await captureRejection(captcha.createChallenge(ticket, "192.0.2.2"));
  expect(expired).toMatchObject({ code: AuthErrorCode.ImageCaptchaTicketExpired });
});

test("Cap challenges expose the configured number of puzzles and difficulty", async () => {
  const redis = {
    set: mock(async () => "OK" as const),
    del: mock(async () => 1),
    getdel: mock(async () => null),
    get: mock(async () => null),
    eval: mock(async () => 0),
    scard: mock(async () => 0),
    multi: () => {
      throw new Error("Challenge creation does not record risk");
    },
  };
  const cap = createHumanVerification({
    clock: { now: Date.now },
    redis,
    logger: { info: mock(), warn: mock() },
    imageCaptcha: {},
    readConfig: async () => ({
      ...SYSTEM_CONFIG_DEFAULTS.human_verification,
      capChallengeCount: 7,
      capChallengeDifficulty: 2,
    }),
    cap: {
      siteKey: "test-site",
      secret: "test-secret",
      challengeTtlMs: 2000,
      tokenTtlSeconds: 60,
    },
  });

  const invalidSite = await captureRejection(cap.createCapChallenge("other-site"));
  expect(invalidSite).toMatchObject({ code: AuthErrorCode.InvalidHumanVerificationSite });
  expect(await cap.createCapChallenge("test-site")).toMatchObject({ challenge: { c: 7, d: 2 } });
});
