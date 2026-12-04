import { mock } from "bun:test";

export function createFakePasswordHasher() {
  return {
    hashPassword: mock(async (password: string) => `hashed:${password}`),
    verifyPassword: mock(async (password: string, hash: string) => hash === `hashed:${password}`),
  };
}
