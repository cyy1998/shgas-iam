import { randomBytes, randomInt, randomUUID } from "node:crypto";

export function createRuntimeClock() {
  return {
    now: Date.now,
    nowDate() {
      return new Date();
    },
  };
}

export function createRuntimeRandom() {
  return {
    uuid: randomUUID,
    integer: randomInt,
    bytes(size: number) {
      return randomBytes(size);
    },
  };
}
