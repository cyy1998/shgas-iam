import { expect, test } from "bun:test";
import {
  createHumanVerification,
  type HumanVerification,
  HumanVerificationAction,
  HumanVerificationRequiredError,
} from "@backend/identity/authentication/human-verification";
import { AuthErrorCode } from "@iam/contracts-auth";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import pino from "pino";
import { expireRedisKey, useAuthRedis } from "../support/auth-testkit";

const getRedis = useAuthRedis();
const loginSms = { usage: "login", phoneNumber: "13800000000" } as const;

async function fixture() {
  const {
    clients: { redis },
  } = await getRedis().openScope("image-captcha", ["redis"]);
  const verification = createHumanVerification({
    redis,
    clock: { now: Date.now },
    readConfig: async () => SYSTEM_CONFIG_DEFAULTS.human_verification,
    logger: pino({ enabled: false }),
    cap: { siteKey: "test-site", secret: "test-image-captcha-secret", challengeTtlMs: 60_000, tokenTtlSeconds: 60 },
    imageCaptcha: { render: () => ({ answer: "AC9TV3", imageBase64: "test-image" }) },
  });
  return { redis, verification };
}

async function ticketForLoginSms(verification: HumanVerification) {
  const error = await captureRejection(verification.verifySmsSend(loginSms));
  if (!(error instanceof HumanVerificationRequiredError) || !error.imageCaptchaTicket) {
    throw new Error("Expected an image CAPTCHA ticket", { cause: error });
  }
  return error.imageCaptchaTicket;
}

test("allows further answers on the same image while limiting submit frequency", async () => {
  const { redis, verification } = await fixture();
  const ticket = await ticketForLoginSms(verification);
  const { challengeId } = await verification.createImageChallenge(ticket);
  for (let i = 0; i < 4; i++) {
    const incorrect = await verification.verifyImageAnswer(ticket, challengeId, "WRONG");
    expect(incorrect).toEqual({ result: "incorrect" });
    if (i === 0) {
      const tooSoon = await captureRejection(verification.verifyImageAnswer(ticket, challengeId, "WRONG"));
      expect(tooSoon).toMatchObject({ code: AuthErrorCode.ImageCaptchaCooldown, retryAfterSeconds: 1 });
    }
    await expireRedisKey(redis, `image-captcha:{iam}:rate-answer-operation:${ticket.split(".")[1]}`, 1_000);
  }
  const verified = await verification.verifyImageAnswer(ticket, challengeId, "ac9tv3");
  if (verified.result !== "verified") throw new Error("Expected an image CAPTCHA proof");
  const input = { ...loginSms, imageCaptchaProof: verified.proof };
  const results = await Promise.allSettled([verification.verifySmsSend(input), verification.verifySmsSend(input)]);

  expect(results).toContainEqual({ status: "fulfilled", value: undefined });
  expect(results).toContainEqual({ status: "rejected", reason: expect.any(HumanVerificationRequiredError) });
}, 10_000);

test("refreshes the image and binds the proof to its operation, target and SMS usage", async () => {
  const { redis, verification } = await fixture();
  const ticket = await ticketForLoginSms(verification);
  const first = await verification.createImageChallenge(ticket);
  const second = await verification.createImageChallenge(ticket);
  const expired = await verification.verifyImageAnswer(ticket, first.challengeId, "AC9TV3");
  expect(expired).toEqual({ result: "expired" });
  await expireRedisKey(redis, `image-captcha:{iam}:rate-answer-operation:${ticket.split(".")[1]}`, 1_000);
  const verified = await verification.verifyImageAnswer(ticket, second.challengeId, "AC9TV3");
  if (verified.result !== "verified") throw new Error("Expected an image CAPTCHA proof");

  const evidence = { imageCaptchaProof: verified.proof };
  const mismatched = [
    await captureRejection(
      verification.beginLoginAttempt(HumanVerificationAction.MobileLogin, loginSms.phoneNumber, evidence),
    ),
    await captureRejection(verification.verifySmsSend({ ...loginSms, ...evidence, phoneNumber: "13900000000" })),
    await captureRejection(
      verification.verifySmsSend({ ...evidence, usage: "password_reset", username: loginSms.phoneNumber }),
    ),
  ];
  for (const error of mismatched) expect(error).toBeInstanceOf(HumanVerificationRequiredError);

  await verification.verifySmsSend({ ...loginSms, ...evidence });
});

test("shares the issue rate limit across new tickets and refreshes for the same operation", async () => {
  const { verification } = await fixture();
  const firstTicket = await ticketForLoginSms(verification);
  const secondTicket = await ticketForLoginSms(verification);
  for (let i = 0; i < 10; i++) {
    await verification.createImageChallenge(firstTicket, "192.0.2.1");
  }
  const limited = await captureRejection(verification.createImageChallenge(secondTicket, "192.0.2.2"));
  expect(limited).toMatchObject({ code: AuthErrorCode.ImageCaptchaCooldown, httpStatus: 429 });
});
