import { expect, test } from "bun:test";
import { UserCreateDtoSchema } from "@backend/directory/domain/user";
import { UserType } from "@iam/contracts-core";

test("user creation normalizes identifiers and bounds the username after trimming", () => {
  const username = "u".repeat(64);
  const input = { username: ` ${username} `, name: " User ", password: "secret", userType: UserType.Formal };

  expect(UserCreateDtoSchema.parse({ ...input, mobile: " ", wxId: " wx-user " })).toMatchObject({
    username,
    name: "User",
    mobile: null,
    wxId: "wx-user",
  });
  expect(UserCreateDtoSchema.safeParse({ ...input, username: `${username}u` }).success).toBe(false);
  expect(UserCreateDtoSchema.safeParse({ ...input, username: " " }).success).toBe(false);
});
