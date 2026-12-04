import { WeakPasswordError } from "@backend/directory/domain/user";
import type { createPasswordHasher } from "@backend/platform/runtime/password-hasher";

const LETTER_CHECK_REGEX = /[a-z]/i;
const DIGIT_CHECK_REGEX = /\d/;

export function isStrongPassword(password: string): boolean {
  if (password.length < 8) {
    return false;
  }
  return LETTER_CHECK_REGEX.test(password) && DIGIT_CHECK_REGEX.test(password);
}

export function assertStrongPassword(password: string) {
  if (!isStrongPassword(password)) {
    throw new WeakPasswordError("新密码强度过低");
  }
}

export function createUserPasswordHelper(passwordHasher: ReturnType<typeof createPasswordHasher>) {
  async function hashUserPassword(password: string) {
    return await passwordHasher.hashPassword(password);
  }

  async function verifyUserPassword(user: { password: string | null }, inputPassword: string) {
    return user.password ? await passwordHasher.verifyPassword(inputPassword, user.password) : false;
  }

  return {
    assertStrongPassword,
    hashUserPassword,
    verifyUserPassword,
  };
}

export type UserPasswordHelper = ReturnType<typeof createUserPasswordHelper>;
