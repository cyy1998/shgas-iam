import { expect, test } from "bun:test";
import { buildEmploymentResignUserAudit } from "@backend/directory/employment/resignation";

test("builds employment resignation as a user target", () => {
  expect(
    buildEmploymentResignUserAudit(
      { id: 1001, username: "zhangsan", name: "张三" },
      { actorType: "system", actorSystemKey: "admin-api" },
      true,
      [],
    ),
  ).toMatchObject({
    action: "admin.employment.resign_user",
    targetType: "user",
    targetId: 1001,
    targetCode: "zhangsan",
    details: {
      username: "zhangsan",
      resigned: true,
      changed: true,
      endedEmployments: [],
    },
  });
});
