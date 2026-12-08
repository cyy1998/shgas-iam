import { expect, mock, spyOn, test } from "bun:test";
import { createPurveyorWelcomeSms } from "../bootstrap";
import { parseIntegrationApiEnv } from "../env";

test("sends a purveyor welcome SMS with the configured origin, portal, signature name, and deadline", async () => {
  const env = parseIntegrationApiEnv({
    NODE_ENV: "production",
    IAM_INTEGRATION_API_DATABASE_URL: "postgresql://iam:password@db/iam",
    IAM_INTEGRATION_API_REDIS_URL: "redis://cache:6379/0",
    IAM_INTEGRATION_API_SMS_URL: "http://sms-gateway/send",
    IAM_INTEGRATION_API_SMS_SIGNATURE_KEY: "test-key",
    IAM_INTEGRATION_API_SMS_ORIGIN: "PARTNER",
    IAM_INTEGRATION_API_SMS_TIMEOUT_MS: "78",
    IAM_INTEGRATION_API_PURVEYOR_PORTAL_URL: "https://purveyor.example.test/register",
    IAM_INTEGRATION_API_PURVEYOR_WELCOME_SIGN_NAME: "合作伙伴服务中心",
  });
  const signal = new AbortController().signal;
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(signal);
  const smsFetch = mock(async (url: string, init: RequestInit) => {
    expect(url).toBe("http://sms-gateway/send");
    expect(init.signal).toBe(signal);
    const body: unknown = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      mobile: "13800000000",
      origin: "PARTNER",
      message: expect.stringMatching(
        /^尊敬的陈先生：\n.*https:\/\/purveyor\.example\.test\/register .*\n合作伙伴服务中心$/u,
      ),
    });
    return new Response();
  });

  try {
    await createPurveyorWelcomeSms(env, smsFetch)?.("13800000000", "陈先生");
    expect(smsFetch).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledWith(78);
  } finally {
    timeout.mockRestore();
  }
});
