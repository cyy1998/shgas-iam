import { randomUUID } from "node:crypto";
import { ClientCodeSchema } from "@iam/contracts-core";
import type { ClientSnapshotAtomicStore } from "./atomic-store";
import { ClientSnapshotInvalidationError } from "./contract";

export function createClientSnapshotInvalidator(store: Pick<ClientSnapshotAtomicStore, "invalidateClient">) {
  return async (code: string) => {
    ClientCodeSchema.parse(code);
    try {
      await store.invalidateClient(code, randomUUID());
    } catch {
      throw new ClientSnapshotInvalidationError();
    }
  };
}
