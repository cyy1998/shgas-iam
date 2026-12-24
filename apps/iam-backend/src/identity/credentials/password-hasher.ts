import { WeakPasswordError } from "@backend/directory/domain/user";
import type { createPasswordHasher } from "@backend/platform/runtime/password-hasher";
import { getNewPasswordIssue } from "@iam/contracts-auth";

export function isStrongPassword(password: string): boolean {
  return getNewPasswordIssue(password) === null;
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
