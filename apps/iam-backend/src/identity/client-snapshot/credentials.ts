import {
  type ClientSsoSecretPepperConfig,
  type StoredClientSsoSecretSlot,
  verifyClientSsoSecretSlots,
} from "@backend/platform/runtime/client-sso-secret";
import { ClientSnapshotUnavailableError } from "./contract";

export interface ClientCredentialSource {
  loadActiveSlots(clientCode: string): Promise<readonly StoredClientSsoSecretSlot[]>;
  recordPreviousSlotUsed(credentialId: string, nowIso: string, cutoffIso: string): Promise<void>;
}

const usageIntervalMs = 60_000;

export function createClientSecretAuthenticator(source: ClientCredentialSource, peppers: ClientSsoSecretPepperConfig) {
  async function recordPreviousUse(credentialId: string, now: Date, cutoff: number) {
    try {
      await source.recordPreviousSlotUsed(credentialId, now.toISOString(), new Date(cutoff).toISOString());
    } catch {
      // Usage telemetry must never block or fail a successful authentication.
    }
  }

  return {
    async authenticate(clientCode: string, secret: string) {
      let slots: readonly StoredClientSsoSecretSlot[];
      try {
        slots = await source.loadActiveSlots(clientCode);
      } catch {
        throw new ClientSnapshotUnavailableError();
      }
      const now = new Date();
      const matched = verifyClientSsoSecretSlots(peppers, clientCode, secret, slots, now);
      if (!matched) return null;
      const cutoff = now.getTime() - usageIntervalMs;
      if (matched.slot === "previous" && (matched.lastUsedAt === null || Date.parse(matched.lastUsedAt) <= cutoff)) {
        void recordPreviousUse(matched.credentialId, now, cutoff);
      }
      return { clientCode, credentialId: matched.credentialId, updatedAt: matched.createdAt, slot: matched.slot };
    },
  };
}
