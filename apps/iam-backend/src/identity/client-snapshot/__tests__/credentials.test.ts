import { expect, test } from "bun:test";
import { testSsoPeppers, testSsoSlot } from "@backend/platform/db/testing/seed";
import { createClientSecretAuthenticator } from "../credentials";

test("写入旧密钥的最近使用时间失败时仍接受重叠期内的凭据", async () => {
  const previous = {
    ...testSsoSlot("portal", "old"),
    slot: "previous" as const,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  const writes: string[] = [];
  const authenticator = createClientSecretAuthenticator(
    {
      async loadActiveSlots() {
        return [previous];
      },
      async recordPreviousSlotUsed(credentialId) {
        writes.push(credentialId);
        throw new Error("write unavailable");
      },
    },
    testSsoPeppers,
  );

  expect(await authenticator.authenticate("portal", "old")).toEqual({
    clientCode: "portal",
    slot: "previous",
    credentialId: previous.credentialId,
    updatedAt: previous.createdAt,
  });
  expect(writes).toEqual([previous.credentialId]);
});
