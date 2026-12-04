import { expect, test } from "bun:test";
import { createAccountRecoveryService } from "@backend/surfaces/auth/services/account-recovery/account-recovery.service";

const boundUser = {
  id: 1,
  username: "zhangsan",
  mobile: "17721462865",
  subjectIdentifier: "20000000-0000-4000-8000-000000000001",
};

test.each([undefined, boundUser.mobile, "177****2865"])("resolves the same bound account for %s", async (phone) => {
  const service = createAccountRecoveryService({ userLookup: { getActiveUserByUsername: async () => boundUser } });
  const account = await service.resolveBoundAccount(boundUser.username, phone);
  expect(account).toMatchObject(boundUser);
});

test.each([null, { ...boundUser, mobile: null }, { ...boundUser, mobile: "13800000000" }])(
  "conceals which account or binding check failed",
  async (user) => {
    const service = createAccountRecoveryService({ userLookup: { getActiveUserByUsername: async () => user } });
    const account = await service.resolveBoundAccount(boundUser.username, "177****2865");
    expect(account).toBeNull();
  },
);
