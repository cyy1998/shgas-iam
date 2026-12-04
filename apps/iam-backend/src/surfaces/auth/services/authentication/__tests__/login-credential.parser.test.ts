import { describe, expect, mock, test } from "bun:test";
import { createLoginCredential } from "@iam/contracts-auth/login-credential";
import { InvalidLoginCredentialError } from "../login-credential.error";
import { createLoginCredentialParser } from "../login-credential.parser";

const KEY_PAIR = {
  privateKey: "319b4e59ca80d7b4cc35955b63da4edf1ed51772ec8f33c0a4f769dda7b9fc65",
  publicKey:
    "04112ddd8854e8262db2520bba112535844884c03348a45fcf4ee0f9a967979be52bd46caf43be697ae557ed2e4fa5b4dca8d2dbfa08c0f2f710c0f61591bb17dc",
};

const EXPECTED_NONCE_KEY = "login-credential-nonce:df0898ddda75af8443f5020488d02cb082de74a1d9dff0bb8547fc1e96d7a14f";

const input = {
  username: "zhangsan",
  password: "pass1234",
  kid: "primary",
  publicKey: KEY_PAIR.publicKey,
  now: 1_780_000_000_000,
  nonce: "fixed-login-nonce-0001",
  encKey: "0123456789abcdeffedcba9876543210",
  macKey: "00112233445566778899aabbccddeeff",
  iv: "fedcba98765432100123456789abcdef",
};

async function captureError(operation: () => Promise<unknown>): Promise<unknown> {
  try {
    await operation();
    return undefined;
  } catch (error) {
    return error;
  }
}

type EvalFn = (script: string, keyCount: number, ...keysAndArgs: string[]) => Promise<unknown>;

function createParser(evalImpl: EvalFn = async () => "OK") {
  const evalMock = mock<EvalFn>(evalImpl);
  return {
    evalMock,
    parser: createLoginCredentialParser({
      nonceStore: { eval: evalMock },
      config: {
        privateKeysByKid: { [input.kid]: KEY_PAIR.privateKey },
        maxSkewMs: 300_000,
        nonceTtlSeconds: 660,
      },
    }),
  };
}

describe("createLoginCredentialParser", () => {
  test("decrypts password credentials and invokes the atomic Redis script with the hashed nonce key", async () => {
    const { parser, evalMock } = createParser();
    const parsed = await parser.parseLoginPasswordCredential(createLoginCredential(input));

    expect(parsed).toEqual({ username: input.username, password: input.password });
    expect(evalMock).toHaveBeenCalledTimes(1);
    const [, keyCount, key, ts, maxSkewMs, minTtlMs, bindingDeadline] = evalMock.mock.calls[0]!;
    expect([keyCount, key, ts, maxSkewMs, minTtlMs, bindingDeadline]).toEqual([
      1,
      EXPECTED_NONCE_KEY,
      String(input.now),
      "300000",
      "660000",
      "",
    ]);
  });

  test.each([
    ["REPLAY", "登录凭证无效"],
    ["INVALID", "登录凭证无效"],
    ["EXPIRED_TIMESTAMP", "登录凭证已过期或设备时间不正确，请校正设备时间后重试"],
  ])("maps Redis script outcome %s to the public credential error", async (outcome, expectedMessage) => {
    const { parser } = createParser(async () => outcome);
    const failure = await captureError(() => parser.parseLoginPasswordCredential(createLoginCredential(input)));

    expect(failure).toBeInstanceOf(InvalidLoginCredentialError);
    expect((failure as Error).message).toBe(expectedMessage);
  });

  test("checks WeChat binding requestId before Redis and forwards the binding deadline", async () => {
    const { parser, evalMock } = createParser();
    const requestId = "a".repeat(48);
    const credential = createLoginCredential({ ...input, wechatQrRequestId: requestId });

    const mismatch = await captureError(() =>
      parser.parseWechatBindingPasswordCredential(credential, {
        requestId: "b".repeat(48),
        expiresAt: input.now + 1000,
      }),
    );
    expect(mismatch).toBeInstanceOf(InvalidLoginCredentialError);
    expect(evalMock).not.toHaveBeenCalled();

    const parsed = await parser.parseWechatBindingPasswordCredential(credential, {
      requestId,
      expiresAt: input.now + 900_000,
    });
    expect(parsed).toEqual({ username: input.username, password: input.password });
    expect(evalMock.mock.calls[0]?.[6]).toBe(String(input.now + 900_000));
  });

  test("fails closed on Redis errors and malformed credentials", async () => {
    const failing = createParser(async () => {
      throw new Error("ECONNREFUSED");
    });
    const redisError = await captureError(() =>
      failing.parser.parseLoginPasswordCredential(createLoginCredential(input)),
    );
    expect(redisError).toBeInstanceOf(InvalidLoginCredentialError);
    expect((redisError as Error).message).toBe("登录凭证无效");

    const { parser, evalMock } = createParser();
    const malformedError = await captureError(() => parser.parseLoginPasswordCredential("not-an-iam-credential"));
    expect(malformedError).toBeInstanceOf(InvalidLoginCredentialError);
    expect(evalMock).not.toHaveBeenCalled();
  });
});
