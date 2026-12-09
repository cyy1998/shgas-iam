import { expect, test } from "bun:test";
import {
  createImageCaptchaService,
  HumanVerificationAction,
} from "@backend/identity/authentication/human-verification";
import { AuthErrorCode } from "@iam/contracts-auth";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { expireRedisKey, useAuthRedis } from "../support/auth-testkit";

const getRedis = useAuthRedis();

async function fixture() {
  const {
    clients: { redis },
  } = await getRedis().openScope("image-captcha", ["redis"]);
  const service = createImageCaptchaService({
    redis,
    readConfig: async () => SYSTEM_CONFIG_DEFAULTS.human_verification,
    secret: "test-image-captcha-secret",
    clock: { now: Date.now },
    render: () => ({ answer: "AC9TV3", imageBase64: "test-image" }),
  });
  return { redis, service };
}

test("allows further answers on the same image while limiting submit frequency", async () => {
  const { redis, service } = await fixture();
  const action = HumanVerificationAction.PasswordLogin;
  const context = { subject: "user" };
  const ticket = await service.issueTicket(action, context);
  if (!ticket) throw new Error("Expected image CAPTCHA ticket");
  const { challengeId } = await service.createChallenge(ticket);
  for (let i = 0; i < 4; i++) {
    const incorrect = await service.verifyAnswer(ticket, challengeId, "WRONG");
    expect(incorrect).toEqual({ result: "incorrect" });
    if (i === 0) {
      const tooSoon = await Promise.allSettled([service.verifyAnswer(ticket, challengeId, "WRONG")]);
      expect(tooSoon[0]).toMatchObject({
        status: "rejected",
        reason: { code: AuthErrorCode.ImageCaptchaCooldown, retryAfterSeconds: 1 },
      });
    }
    await expireRedisKey(redis, `image-captcha:{iam}:rate-answer-operation:${ticket.split(".")[1]}`, 1_000);
  }
  const verified = await service.verifyAnswer(ticket, challengeId, "ac9tv3");
  expect(verified.result).toBe("verified");
  if (verified.result !== "verified") throw new Error("Expected an image CAPTCHA proof");
  const scopedContext = { ...context, imageCaptchaProof: verified.proof };
  const results = await Promise.all([
    service.verifyProof(action, scopedContext),
    service.verifyProof(action, scopedContext),
  ]);
  expect(results).toContain(true);
  expect(results).toContain(false);
}, 10_000);

test("refreshes the image and binds the proof to its operation, target and SMS usage", async () => {
  const { redis, service } = await fixture();
  const action = HumanVerificationAction.SendSmsCode;
  const phoneNumber = "13800000000";
  const context = { subject: phoneNumber, sms: { usage: "login" as const, phoneNumber } };
  const ticket = await service.issueTicket(action, context);
  if (!ticket) throw new Error("Expected image CAPTCHA ticket");
  const first = await service.createChallenge(ticket);
  const second = await service.createChallenge(ticket);
  const expired = await service.verifyAnswer(ticket, first.challengeId, "AC9TV3");
  expect(expired).toEqual({ result: "expired" });
  await expireRedisKey(redis, `image-captcha:{iam}:rate-answer-operation:${ticket.split(".")[1]}`, 1_000);
  const verified = await service.verifyAnswer(ticket, second.challengeId, "AC9TV3");
  if (verified.result !== "verified") throw new Error("Expected an image CAPTCHA proof");

  const original = { ...context, imageCaptchaProof: verified.proof };
  const differentOperation = await service.verifyProof(HumanVerificationAction.MobileLogin, original);
  expect(differentOperation).toBe(false);
  const differentTarget = await service.verifyProof(action, { ...original, subject: "13900000000" });
  expect(differentTarget).toBe(false);
  const differentUsage = await service.verifyProof(action, {
    ...original,
    sms: { ...context.sms, usage: "password_reset" },
  });
  expect(differentUsage).toBe(false);
  const consumed = await service.verifyProof(action, original);
  expect(consumed).toBe(true);
});

test("shares the issue rate limit across new tickets and refreshes for the same operation", async () => {
  const { service } = await fixture();
  const action = HumanVerificationAction.OpenUserInfoLookup;
  const context = { subject: "user" };
  const firstTicket = await service.issueTicket(action, context);
  const secondTicket = await service.issueTicket(action, context);
  if (!firstTicket || !secondTicket) throw new Error("Expected image CAPTCHA tickets");
  for (let i = 0; i < 10; i++) {
    await service.createChallenge(firstTicket, "192.0.2.1");
  }
  const limited = await Promise.allSettled([service.createChallenge(secondTicket, "192.0.2.2")]);
  expect(limited[0]).toMatchObject({
    status: "rejected",
    reason: { code: AuthErrorCode.ImageCaptchaCooldown, httpStatus: 429 },
  });
});
