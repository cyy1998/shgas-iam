import { describe, expect, test } from "bun:test";
import { createUserPasswordHelper } from "../password-hasher";
import { createFakePasswordHasher } from "./fakes";

describe("user helper factories", () => {
  test("hashes and verifies passwords through injected hasher", async () => {
    const passwordHelper = createUserPasswordHelper(createFakePasswordHasher());

    const hashed = await passwordHelper.hashUserPassword("Abcd1234");
    expect(hashed).toBe("hashed:Abcd1234");
    const verified = await passwordHelper.verifyUserPassword({ password: "hashed:Abcd1234" }, "Abcd1234");
    expect(verified).toBe(true);
    expect(() => passwordHelper.assertStrongPassword("short")).toThrow("新密码强度过低");
  });
});
