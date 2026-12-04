import { hash as hashSecret, compare as verifySecret } from "bcrypt-ts";

export function createPasswordHasher(cost: number) {
  return {
    async hashPassword(password: string) {
      return await hashSecret(password, cost);
    },
    async verifyPassword(password: string, hashedPassword: string) {
      return await verifySecret(password, hashedPassword);
    },
  };
}
