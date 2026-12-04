import { MobileAlreadyExistsError, normalizeRegisteredIdentifier } from "@backend/directory/domain/user";
import type { DbClient } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { firstRow } from "@backend/platform/db/query-utils";
import {
  USER_MOBILE_UNIQUE_INDEX,
  USER_WECHAT_EXTERNAL_BINDING_UNIQUE_INDEX,
  USER_WX_ID_UNIQUE_INDEX,
  users,
  userWechatExternalBindings,
} from "@backend/platform/db/schema/public";
import type { WechatExternalIdentity } from "@backend/surfaces/auth/services/authentication/wechat-qr-identity.type";
import { UserStatus } from "@iam/contracts-core";
import { and, eq, isNull } from "drizzle-orm";

export function createUserRepository(db: DbClient) {
  async function findRegisteredWechatExternalIdentity({ corpId, openId }: WechatExternalIdentity) {
    return (
      firstRow(
        await db
          .select({ userId: users.id, subjectIdentifier: users.subjectIdentifier })
          .from(userWechatExternalBindings)
          .innerJoin(users, eq(users.id, userWechatExternalBindings.userId))
          .where(
            and(
              eq(userWechatExternalBindings.corpId, corpId),
              eq(userWechatExternalBindings.openId, openId),
              isNull(userWechatExternalBindings.revokedAt),
              eq(users.isDelete, false),
            ),
          )
          .limit(1),
      ) ?? null
    );
  }

  return {
    findRegisteredWechatExternalIdentity,
    async isMobileRegisteredByOtherUser(mobile: string, userId: number) {
      return (
        (await db.query.users.findFirst({
          columns: { id: true },
          where: { mobile, isDelete: false, id: { ne: userId } },
        })) !== undefined
      );
    },
    async lockUserByUsername(username: string) {
      return (
        firstRow(
          await db
            .select({ id: users.id })
            .from(users)
            .where(and(eq(users.username, username), eq(users.status, UserStatus.Enable), eq(users.isDelete, false)))
            .for("update"),
        ) ?? null
      );
    },
    async lockUserById(id: number) {
      return (
        firstRow(
          await db
            .select({ id: users.id })
            .from(users)
            .where(and(eq(users.id, id), eq(users.isDelete, false)))
            .for("update"),
        ) ?? null
      );
    },
    async getUserById(userId: number) {
      return (
        (await db.query.users.findFirst({
          where: {
            id: userId,
            status: UserStatus.Enable,
            isDelete: false,
          },
        })) ?? null
      );
    },
    async getUserBySubjectIdentifier(subjectIdentifier: string) {
      return (
        (await db.query.users.findFirst({
          where: {
            subjectIdentifier,
            status: UserStatus.Enable,
            isDelete: false,
          },
        })) ?? null
      );
    },
    async getUserByUsername(username: string) {
      return (
        (await db.query.users.findFirst({
          where: {
            username,
            status: UserStatus.Enable,
            isDelete: false,
          },
        })) ?? null
      );
    },
    async findUserIdentityByUsername(username: string) {
      return (
        (await db.query.users.findFirst({
          columns: { id: true },
          where: { username, isDelete: false },
        })) ?? null
      );
    },
    async findRegisteredWechatMember(wxId: string) {
      const user = await db.query.users.findFirst({
        columns: { id: true, subjectIdentifier: true },
        where: { wxId, isDelete: false },
      });
      return user ? { userId: user.id, subjectIdentifier: user.subjectIdentifier } : null;
    },
    async getUserByWxId(wxId: string) {
      const registeredWxId = normalizeRegisteredIdentifier(wxId);
      if (registeredWxId === null) return null;
      return (
        (await db.query.users.findFirst({
          where: {
            wxId: registeredWxId,
            status: UserStatus.Enable,
            isDelete: false,
          },
        })) ?? null
      );
    },
    async getUserByMobile(mobile: string) {
      const registeredMobile = normalizeRegisteredIdentifier(mobile);
      if (registeredMobile === null) return null;
      return (
        (await db.query.users.findFirst({
          where: {
            mobile: registeredMobile,
            status: UserStatus.Enable,
            isDelete: false,
          },
        })) ?? null
      );
    },
    async setPassword(userId: number, password: string) {
      return firstRow(
        await db
          .update(users)
          .set({ password })
          .where(and(eq(users.id, userId), eq(users.status, UserStatus.Enable), eq(users.isDelete, false)))
          .returning(),
      )!;
    },
    async resetPasswordForBoundMobile(userId: number, mobile: string, password: string): Promise<boolean> {
      const activeBinding = and(
        eq(users.id, userId),
        eq(users.status, UserStatus.Enable),
        eq(users.isDelete, false),
        eq(users.mobile, mobile),
      );
      const locked = await db.select({ id: users.id }).from(users).where(activeBinding).for("update");
      if (locked.length !== 1) return false;
      const updated = await db.update(users).set({ password }).where(activeBinding).returning({ id: users.id });
      return updated.length === 1;
    },
    async setFirstWechatBinding(userId: number, wxId: string) {
      try {
        const updated = await db
          .update(users)
          .set({ wxId })
          .where(
            and(
              eq(users.id, userId),
              eq(users.status, UserStatus.Enable),
              eq(users.isDelete, false),
              isNull(users.wxId),
            ),
          )
          .returning({ id: users.id });
        if (updated.length !== 1) throw new Error("WeCom binding user changed under lock");
        return "bound" as const;
      } catch (error) {
        const detail = extractPostgresError(error);
        if (detail?.code === "23505" && detail.constraint === USER_WX_ID_UNIQUE_INDEX) return "conflict" as const;
        throw error;
      }
    },
    async bindWechatExternalIdentity(userId: number, identity: WechatExternalIdentity) {
      const existing = await findRegisteredWechatExternalIdentity(identity);
      if (existing) {
        return existing.userId === userId ? { kind: "already_bound" as const } : { kind: "binding_conflict" as const };
      }
      try {
        const binding = firstRow(
          await db
            .insert(userWechatExternalBindings)
            .values({ userId, corpId: identity.corpId, openId: identity.openId })
            .returning({ id: userWechatExternalBindings.id }),
        );
        if (!binding) throw new Error("WeCom external binding was not created");
        return { kind: "bound" as const, id: binding.id };
      } catch (error) {
        const detail = extractPostgresError(error);
        if (detail?.code === "23505" && detail.constraint === USER_WECHAT_EXTERNAL_BINDING_UNIQUE_INDEX) {
          return { kind: "binding_conflict" as const };
        }
        throw error;
      }
    },
    async setMobile(userId: number, phoneNumber: string) {
      try {
        return firstRow(
          await db
            .update(users)
            .set({ mobile: phoneNumber })
            .where(and(eq(users.id, userId), eq(users.status, UserStatus.Enable), eq(users.isDelete, false)))
            .returning(),
        );
      } catch (error) {
        const detail = extractPostgresError(error);
        if (detail?.code === "23505" && detail.constraint === USER_MOBILE_UNIQUE_INDEX) {
          throw new MobileAlreadyExistsError();
        }
        throw error;
      }
    },
    async updateEnabledUserStatus(userId: number, status: UserStatus) {
      return (
        firstRow(
          await db
            .update(users)
            .set({ status })
            .where(and(eq(users.id, userId), eq(users.status, UserStatus.Enable), eq(users.isDelete, false)))
            .returning(),
        ) ?? null
      );
    },
  };
}

export type UserRepository = ReturnType<typeof createUserRepository>;
