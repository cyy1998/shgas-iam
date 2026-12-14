import { expect, mock, test } from "bun:test";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { HumanVerificationRequiredError } from "../internal/human-verification/human-verification.error";
import { HumanVerificationAction as Action } from "../internal/human-verification/human-verification-action";
import { createHumanVerificationCore } from "../internal/human-verification/human-verification-core";

function fixture(capEnabled = true) {
  const failures = new Map<string, number>();
  const lookups = new Map<string, Set<string>>();
  const actions = new Map<string, Action>();
  const validateToken = mock(async (token: string) => ({ success: token === "valid" }));
  const issueTicket = mock(async () => "image-ticket");
  const verification = createHumanVerificationCore({
    logger: { warn: mock(), info: mock() },
    readConfig: async () => ({
      ...SYSTEM_CONFIG_DEFAULTS.human_verification,
      capEnabled,
      loginFailureThreshold: 2,
      lookupThreshold: 2,
    }),
    riskStore: {
      countFailures: async (key) => failures.get(key) ?? 0,
      recordFailure: async (key) => {
        failures.set(key, (failures.get(key) ?? 0) + 1);
      },
      countLookups: async (key) => lookups.get(key)?.size ?? 0,
      recordLookup: async (key, username) => {
        lookups.set(key, (lookups.get(key) ?? new Set()).add(username));
      },
    },
    capVerifier: {
      consumeAction: async (token) => {
        const action = actions.get(token);
        actions.delete(token);
        return action ?? null;
      },
      validateToken,
    },
    image: { issueTicket, verifyProof: async (_, context) => context.imageCaptchaProof === "verified" },
  });
  return { ...verification, actions, validateToken, issueTicket };
}

test("password and WeChat binding failures share the subject and IP thresholds", async () => {
  const { beginLoginAttempt, issueTicket } = fixture();
  const requestContext = { ip: "192.0.2.1", requestId: null, traceId: null };
  for (const action of [Action.PasswordLogin, Action.WechatBindingPassword] as const) {
    const attempt = await beginLoginAttempt(action, "mei", {}, { requestContext });
    await attempt.recordFailure();
  }
  expect(issueTicket).not.toHaveBeenCalled();
  expect(await captureRejection(beginLoginAttempt(Action.PasswordLogin, "mei", {}))).toBeInstanceOf(
    HumanVerificationRequiredError,
  );
  expect(
    await captureRejection(beginLoginAttempt(Action.PasswordLogin, "other", {}, { requestContext })),
  ).toBeInstanceOf(HumanVerificationRequiredError);
  await beginLoginAttempt(Action.MobileLogin, "mei", {}, { requestContext });
});

test("lookup risk counts distinct usernames per IP", async () => {
  const { verifyMaskedMobileLookup } = fixture();
  const context = { ip: "192.0.2.1", requestId: null, traceId: null };
  for (const username of ["mei", "mei", "chen"]) await verifyMaskedMobileLookup(username, {}, context);
  expect(await captureRejection(verifyMaskedMobileLookup("mei", {}, context))).toBeInstanceOf(
    HumanVerificationRequiredError,
  );
  await verifyMaskedMobileLookup("mei", {}, { ip: "192.0.2.2", requestId: null, traceId: null });
});

test("CAP is single use and bound to an action, with image fallback on rejection", async () => {
  const { verifyPasswordReset, actions, validateToken, issueTicket } = fixture();
  actions.set("valid", Action.PasswordReset);
  actions.set("invalid", Action.PasswordReset);
  actions.set("wrong-action", Action.SendSmsCode);
  await verifyPasswordReset("mei", { capToken: "valid" });
  expect(issueTicket).not.toHaveBeenCalled();
  for (const capToken of ["valid", "wrong-action", "invalid"]) {
    expect(await captureRejection(verifyPasswordReset("mei", { capToken }))).toMatchObject({
      imageCaptchaTicket: "image-ticket",
    });
  }
  expect(validateToken).toHaveBeenCalledTimes(2);
  await verifyPasswordReset("mei", { imageCaptchaProof: "verified" });
  expect(await captureRejection(verifyPasswordReset("mei", { imageCaptchaProof: "invalid" }))).toBeInstanceOf(
    HumanVerificationRequiredError,
  );
});

test("disabled verification bypasses forced actions and submitted proofs", async () => {
  const { verifySmsSend, verifyPasswordReset, validateToken, issueTicket } = fixture(false);
  await verifySmsSend({ usage: "login", phoneNumber: "13800000000" });
  await verifyPasswordReset("mei", { capToken: "invalid", imageCaptchaProof: "invalid" });
  expect(validateToken).not.toHaveBeenCalled();
  expect(issueTicket).not.toHaveBeenCalled();
});
