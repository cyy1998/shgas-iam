import { describe, expect, mock, test } from "bun:test";
import { OrganizationHasEmploymentError } from "@backend/directory/domain/organization";
import { UserHasOpenEmploymentError } from "@backend/directory/domain/user";
import { createOrganizationAdapter } from "@backend/surfaces/admin/routes/admin/organization/organization.adapter";
import { createPositionAdapter } from "@backend/surfaces/admin/routes/admin/position/position.adapter";
import { createUserAdapter } from "@backend/surfaces/admin/routes/admin/user/user.adapter";
import { PositionHasEmploymentError } from "@backend/surfaces/admin/services/position/contracts";
import { OrganizationStatus, PositionStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import type { Context } from "hono";
import { getTestAdminAuthorizationValue } from "../../../testing/admin-authorization";

function createCallerContext() {
  const hono = {
    get: mock((key: string) => {
      const authorizationValue = getTestAdminAuthorizationValue(key);
      if (authorizationValue !== undefined) return authorizationValue;
      if (key === "userId") return 1001;
      if (key === "username") return "admin";
      return undefined;
    }),
    req: {
      header: mock(() => undefined),
      method: "PATCH",
      path: "/admin/lifecycle",
    },
  } as unknown as Context;
  return { hono };
}

describe("Open Employment parent lifecycle adapter conflicts", () => {
  test("returns a stable Position conflict that the Admin page can display", async () => {
    const adapter = createPositionAdapter({
      positionService: {
        updatePositionStatus: async () => {
          throw new PositionHasEmploymentError();
        },
      },
    } as any);
    const caller = adapter.positionAdminRouter.createCaller(createCallerContext());

    expect(
      await captureRejection(
        caller.updateStatus({
          posCode: "DEV",
          status: PositionStatus.Disable,
        }),
      ),
    ).toMatchObject({
      code: "CONFLICT",
      message: "该岗位存在开放任职，无法停用或删除",
    });
  });

  test("returns a stable Organization conflict that the Admin page can display", async () => {
    const adapter = createOrganizationAdapter({
      organizationService: {
        updateOrganizationStatus: async () => {
          throw new OrganizationHasEmploymentError();
        },
      },
    } as any);
    const caller = adapter.organizationAdminRouter.createCaller(createCallerContext());

    expect(
      await captureRejection(
        caller.updateStatus({
          orgCode: "ORG",
          status: OrganizationStatus.Disable,
        }),
      ),
    ).toMatchObject({
      code: "CONFLICT",
      message: "该组织层级内存在开放任职，无法停用或删除",
    });
  });

  test("returns a stable User deletion conflict that the Admin page can display", async () => {
    const adapter = createUserAdapter({
      random: { password: () => "unused" },
      userService: {
        deleteUser: async () => {
          throw new UserHasOpenEmploymentError();
        },
      },
    } as any);
    const caller = adapter.userAdminRouter.createCaller(createCallerContext());

    expect(await captureRejection(caller.delete({ username: "zhangsan" }))).toMatchObject({
      code: "CONFLICT",
      message: "该用户存在开放任职，无法删除",
    });
  });
});
