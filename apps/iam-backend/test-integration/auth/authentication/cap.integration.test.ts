import { expect, spyOn, test } from "bun:test";
import {
  createHumanVerification,
  type HumanVerification,
  HumanVerificationAction,
  HumanVerificationRequiredError,
} from "@backend/identity/authentication/human-verification";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import pino from "pino";
import { useAuthRedis } from "../support/auth-testkit";

const getRedis = useAuthRedis();
const siteKey = "test-cap-site";
const sms = { usage: "password_reset", username: "zhangsan" } as const;

async function fixture() {
  const {
    clients: { redis },
  } = await getRedis().openScope("cap", ["redis"]);
  const logger = pino({ enabled: false });
  const config = {
    ...SYSTEM_CONFIG_DEFAULTS.human_verification,
    capChallengeCount: 1,
    capChallengeDifficulty: 0,
    imageCaptchaEnabled: false,
    loginFailureThreshold: 2,
  };
  const verification = createHumanVerification({
    redis,
    clock: { now: Date.now },
    logger,
    readConfig: async () => config,
    cap: {
      siteKey,
      secret: "test-cap-secret",
      challengeTtlMs: 60_000,
      tokenTtlSeconds: 60,
    },
    imageCaptcha: {},
  });
  return { config, verification, logger };
}

async function createSolvedChallenge(verification: HumanVerification) {
  const { token } = await verification.createCapChallenge(siteKey);
  if (!token) throw new Error("Expected a CAP challenge token");
  return { token, solutions: [0] };
}

async function createSmsToken(verification: HumanVerification) {
  const redeemed = await verification.redeemCapChallenge(
    siteKey,
    await createSolvedChallenge(verification),
    HumanVerificationAction.SendSmsCode,
  );
  if (!redeemed.success || !redeemed.token) throw new Error("Expected the CAP challenge to redeem");
  return redeemed.token;
}

test("allows one concurrent verification of a CAP action token", async () => {
  const { verification } = await fixture();
  const capToken = await createSmsToken(verification);

  const results = await Promise.allSettled(
    Array.from({ length: 20 }, () => verification.verifySmsSend({ ...sms, capToken })),
  );

  expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  expect(results.filter(({ status }) => status === "rejected")).toEqual(
    Array.from({ length: 19 }, () => ({
      status: "rejected",
      reason: expect.any(HumanVerificationRequiredError),
    })),
  );
});

test("allows one concurrent redemption of a CAP challenge", async () => {
  const { verification } = await fixture();
  const input = await createSolvedChallenge(verification);

  const results = await Promise.all(Array.from({ length: 20 }, () => verification.redeemCapChallenge(siteKey, input)));

  expect(results.filter((result) => result.success)).toHaveLength(1);
});

test("a request with CAP disabled leaves the action token available", async () => {
  const { config, verification } = await fixture();
  const capToken = await createSmsToken(verification);

  config.capEnabled = false;
  await verification.verifySmsSend({ ...sms, capToken });
  config.capEnabled = true;
  await verification.verifySmsSend({ ...sms, capToken });
  expect(await captureRejection(verification.verifySmsSend({ ...sms, capToken }))).toBeInstanceOf(
    HumanVerificationRequiredError,
  );
});

test("logs verification requirements and successful validation with request context", async () => {
  const { logger, verification } = await fixture();
  const capToken = await createSmsToken(verification);
  const info = spyOn(logger, "info");
  const requestContext = {
    ip: "203.0.113.10",
    requestId: "req-cap",
    traceId: "11111111111111111111111111111111",
  };
  await verification.verifySmsSend({ ...sms, capToken }, requestContext);
  expect(info).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "human_verification.required",
      action: HumanVerificationAction.SendSmsCode,
      subject: sms.username,
      ...requestContext,
    }),
    "human verification required for action",
  );
  expect(info).toHaveBeenCalledWith(
    expect.objectContaining({ event: "human_verification.token.validated", ...requestContext }),
    "human verification token validated",
  );
});

test("requires CAP for SMS sends and counts WeChat password failures against password login by subject and IP", async () => {
  const { verification } = await fixture();
  const requestContext = { ip: "203.0.113.10", requestId: null, traceId: null };
  const bindingAction = HumanVerificationAction.WechatBindingPassword;
  const loginAction = HumanVerificationAction.PasswordLogin;
  const begin = (
    action: typeof bindingAction | typeof loginAction,
    username: string = sms.username,
    ip = requestContext.ip,
  ) => verification.beginLoginAttempt(action, username, {}, { requestContext: { ...requestContext, ip } });

  expect(await captureRejection(verification.verifySmsSend(sms, requestContext))).toBeInstanceOf(
    HumanVerificationRequiredError,
  );
  const binding = await begin(bindingAction);
  await binding.recordFailure();
  const login = await begin(loginAction);
  await login.recordFailure();
  expect(await captureRejection(begin(loginAction, "another-user"))).toBeInstanceOf(HumanVerificationRequiredError);
  expect(await captureRejection(begin(loginAction, sms.username, "203.0.113.11"))).toBeInstanceOf(
    HumanVerificationRequiredError,
  );
  await begin(loginAction, "another-user", "203.0.113.11");
});
