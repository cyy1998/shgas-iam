import { describe, expect, test } from "bun:test";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedUser } from "@backend/platform/db/testing/seed";
import { createUserRepository } from "@backend/surfaces/auth/services/user/user.repository";
import { UserStatus } from "@iam/contracts-core";

const getHarness = useDrizzlePostgresTestHarness();

describe("Account Recovery account existence", () => {
  test.each([UserStatus.Enable, UserStatus.Pause, UserStatus.Disable])(
    "recognizes an existing %s account even without a published Profile",
    async (status) => {
      const { db } = getHarness();
      const { id, username } = await seedUser(db, { status });
      const result = await createUserRepository(db).findUserIdentityByUsername(username);
      expect(result).toEqual({ id });
    },
  );

  test("treats deleted and unknown accounts as absent", async () => {
    const { db } = getHarness();
    const { username } = await seedUser(db, { isDelete: true });
    const repository = createUserRepository(db);
    const deleted = await repository.findUserIdentityByUsername(username);
    const unknown = await repository.findUserIdentityByUsername("unknown");
    expect(deleted).toBeNull();
    expect(unknown).toBeNull();
  });
});
