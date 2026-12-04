import { expect, test } from "bun:test";
import { buildAdminUserAudit } from "../internal/audit";

test("builds user mutation payload with masked target mobile and patch mobile", () => {
  expect(
    buildAdminUserAudit(
      "admin.user.update",
      { id: 1001, username: "zhangsan", name: "张三", mobile: "17721462865" },
      { patch: { mobile: "17700001111" } },
      { actorType: "admin", actorUsername: "admin" },
    ),
  ).toMatchObject({
    action: "admin.user.update",
    actorType: "admin",
    actorUsername: "admin",
    targetType: "user",
    targetCode: "zhangsan",
    details: expect.objectContaining({
      targetMobile: "177****2865",
      patch: { mobile: "177****1111" },
    }),
  });
});
