import {
  MobileAlreadyExistsError,
  normalizeRegisteredIdentifier,
  type UserCreateDto,
  UsernameAlreadyExistsError,
  WxIdAlreadyExistsError,
} from "@backend/directory/domain/user";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { firstRow } from "@backend/platform/db/query-utils";
import { USER_MOBILE_UNIQUE_INDEX, USER_WX_ID_UNIQUE_INDEX, users } from "@backend/platform/db/schema/public";
import type { SqlSession } from "@backend/platform/unit-of-work";
import { UserStatus } from "@iam/contracts-core";
import type { CustomAttributeValues } from "@iam/contracts-core/custom-attributes";
import { and, eq, sql } from "drizzle-orm";

type UserCreateValues = UserCreateDto & { subjectIdentifier: string; customAttributes?: CustomAttributeValues };

export function rethrowUserWriteError(error: unknown, operation: "admin" | "registration" | "mobile"): never {
  const detail = extractPostgresError(error);
  if (detail?.code === "23505") {
    switch (detail.constraint) {
      case "user_username_key":
      case "user_username_unique":
        if (operation !== "mobile") throw new UsernameAlreadyExistsError();
        break;
      case USER_MOBILE_UNIQUE_INDEX:
        throw new MobileAlreadyExistsError();
      case USER_WX_ID_UNIQUE_INDEX:
        if (operation === "admin") throw new WxIdAlreadyExistsError();
        break;
    }
  }
  throw error;
}

export const nextUserAccessVersion = sql`${users.accessVersion} + 1`;

export function createUserStore(db: Pick<SqlSession, "query" | "select" | "update" | "insert">) {
  async function findActiveUser(
    where:
      | { id: number }
      | { subjectIdentifier: string }
      | { username: string }
      | { mobile: string }
      | { wxId: string },
  ) {
    return (
      (await db.query.users.findFirst({ where: { ...where, status: UserStatus.Enable, isDelete: false } })) ?? null
    );
  }

  return {
    async getAnyUserByUsername(username: string) {
      return (await db.query.users.findFirst({ where: { username } })) ?? null;
    },
    async lockUserByUsername(username: string, includeDeleted = false) {
      return firstRow(
        await db
          .select()
          .from(users)
          .where(and(eq(users.username, username), includeDeleted ? undefined : eq(users.isDelete, false)))
          .for("update"),
      );
    },
    async setPassword(userId: number, password: string, revokeAllSessions = false) {
      return firstRow(
        await db
          .update(users)
          .set({ password, accessVersion: revokeAllSessions ? nextUserAccessVersion : undefined })
          .where(and(eq(users.id, userId), eq(users.status, UserStatus.Enable), eq(users.isDelete, false)))
          .returning(),
      );
    },
    getUserById: (id: number) => findActiveUser({ id }),
    getUserBySubjectIdentifier: (subjectIdentifier: string) => findActiveUser({ subjectIdentifier }),
    getUserByUsername: (username: string) => findActiveUser({ username }),
    async getUserByMobile(mobile: string) {
      const registeredMobile = normalizeRegisteredIdentifier(mobile);
      return registeredMobile === null ? null : await findActiveUser({ mobile: registeredMobile });
    },
    async getUserByWxId(wxId: string) {
      const registeredWxId = normalizeRegisteredIdentifier(wxId);
      return registeredWxId === null ? null : await findActiveUser({ wxId: registeredWxId });
    },
    async setUser(data: UserCreateValues, operation: "admin" | "registration") {
      try {
        return firstRow(await db.insert(users).values(data).returning());
      } catch (error) {
        rethrowUserWriteError(error, operation);
      }
    },
  };
}
