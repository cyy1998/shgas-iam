import { expect, test } from "bun:test";
import { rotateAndDeliver } from "../delivery";

const rotation = {
  clientCode: "app",
  familyId: "family",
  oldRefreshToken: "previous",
  newRefreshToken: "next",
  clientTtlSeconds: 60,
  refreshTtlSeconds: 30,
  access: { protocol: "custom_sso", bearer: "candidate", ttlSeconds: 10 },
  graceWindowMs: 5000,
  graceFingerprint: "custom_sso",
  gracePayload: { sid: "candidate" },
} as const;

test.each(["rotated", "grace_hit"] as const)("%s delivers the payload returned by storage", async (kind) => {
  const result = await rotateAndDeliver(
    {
      async rotateOrClaimGrace() {
        return { kind, familyId: "family", generation: 2, payload: { sid: "stored" } };
      },
      async revokeFamily() {
        throw new Error("Unexpected revocation");
      },
    },
    rotation,
    1000,
    (payload) => payload.sid,
  );
  expect(result).toEqual({ kind: "delivered", value: "stored" });
});

test("zero-grace delivery preserves an already revoked family and the original failure", async () => {
  const error = new Error("Delivery failed");
  const result = await rotateAndDeliver(
    {
      async rotateOrClaimGrace() {
        return { kind: "rotated", familyId: "family", generation: 2, payload: rotation.gracePayload };
      },
      async revokeFamily() {
        return { kind: "family_revoked" };
      },
    },
    { ...rotation, graceWindowMs: 0 },
    1000,
    () => {
      throw error;
    },
  );
  expect(result).toEqual({ kind: "delivery_compensated", status: "family_revoked", error });
});
