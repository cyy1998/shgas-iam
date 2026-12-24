import { describe, expect, test } from "bun:test";
import { createPasswordHasher } from "@backend/platform/runtime/password-hasher";
import { newPasswordCases } from "@iam/contracts-auth/testing";
import { isStrongPassword } from "../password-hasher";

test.each(newPasswordCases)("validates new password '$password' without trimming", ({ password, valid }) => {
  expect(isStrongPassword(password)).toBe(valid);
});

const { hashPassword, verifyPassword } = createPasswordHasher(4);

const EXISTING_BCRYPT_TS_8_HASH = "$2b$04$ZwwFh9CSK/owUc7IdLKdFOPiqfxmljguVbVqfGRZq8J9tkkdrcxH2";

describe("bcrypt password compatibility", () => {
  test("verifies an existing bcrypt-ts 8 hash and rejects a wrong password", async () => {
    expect(await verifyPassword("Existing123!", EXISTING_BCRYPT_TS_8_HASH)).toBe(true);
    expect(await verifyPassword("Wrong123!", EXISTING_BCRYPT_TS_8_HASH)).toBe(false);
  });

  test("round-trips newly created hashes without storing the password", async () => {
    const password = "NewSecret123!";
    const secretHash = await hashPassword(password);

    expect(secretHash).not.toContain(password);
    expect(await verifyPassword(password, secretHash)).toBe(true);
    expect(await verifyPassword("Wrong123!", secretHash)).toBe(false);
  });
});
