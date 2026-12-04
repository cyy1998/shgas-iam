import { mock } from "bun:test";
import type { AfterCommitLoggerPort } from "@backend/platform/unit-of-work";
import { createImmediateUnitOfWork as createImmediateUnitOfWorkBase } from "@backend/platform/unit-of-work/testing";

export function createImmediateUnitOfWork<TxPorts extends object>(
  txPorts: TxPorts,
  options: { logger?: AfterCommitLoggerPort } = {},
) {
  return createImmediateUnitOfWorkBase(txPorts, options);
}

export function createFakePasswordHasher() {
  return {
    hashPassword: mock(async (password: string) => `hashed:${password}`),
  };
}

export function createFakeRandom() {
  return {
    uuid: mock(() => "00000000-0000-4000-8000-000000000001"),
    password: mock(() => "Rand1234"),
    integer: mock((min: number) => min),
    bytes: mock((size: number) => new Uint8Array(size)),
  };
}

export function createFakeClock(now = new Date("2026-01-01T00:00:00Z").getTime()) {
  return {
    now: mock(() => now),
    nowDate: mock(() => new Date(now)),
  };
}

export function unexpectedTestCall(): never {
  throw new Error("Unexpected call to a test dependency");
}
