import type { Database } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { firstRow } from "@backend/platform/db/query-utils";
import { USER_WX_ID_UNIQUE_INDEX, users, userWechatExternalBindings } from "@backend/platform/db/schema/public";
import type { SqlSession } from "@backend/platform/unit-of-work";
import { UserStatus } from "@iam/contracts-core";
import { and, eq, isNull, sql } from "drizzle-orm";
import { createUserStore, nextUserAccessVersion, rethrowUserWriteError } from "./internal/records";

type WechatExternalIdentity = { corpId: string; openId: string };

export function createAuthUserFacts(db: Database | SqlSession) {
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

  const shared = createUserStore(db);
  return {
    getUserById: shared.getUserById,
    getUserByMobile: shared.getUserByMobile,
    getUserBySubjectIdentifier: shared.getUserBySubjectIdentifier,
    getUserByUsername: shared.getUserByUsername,
    getUserByWxId: shared.getUserByWxId,
    setPassword: shared.setPassword,
    findRegisteredWechatExternalIdentity,
    async isMobileRegisteredByOtherUser(mobile: string, userId: number) {
      return (
        (await db.query.users.findFirst({
          columns: { id: true },
          where: { mobile, isDelete: false, id: { ne: userId } },
        })) !== undefined
      );
    },
    async getSelfAccountBySubjectIdentifier(subjectIdentifier: string) {
      return (
        (await db.query.users.findFirst({
          columns: { id: true, username: true, name: true, password: true },
          where: { subjectIdentifier, status: UserStatus.Enable, isDelete: false },
        })) ?? null
      );
    },
    async compareAndSetPassword(userId: number, expectedPasswordHash: string, password: string) {
      return (
        firstRow(
          await db
            .update(users)
            .set({ password })
            .where(
              and(
                eq(users.id, userId),
                eq(users.status, UserStatus.Enable),
                eq(users.isDelete, false),
                eq(users.password, expectedPasswordHash),
              ),
            )
            .returning({ id: users.id }),
        ) ?? null
      );
    },
    async getPasswordLoginUser(username: string) {
      return (
        (await db.query.users.findFirst({
          columns: { id: true, subjectIdentifier: true, username: true, name: true },
          where: { username, status: UserStatus.Enable, isDelete: false },
        })) ?? null
      );
    },
    async getActivePasswordHashByUserId(userId: number) {
      return firstRow(
        await db
          .select({ password: users.password })
          .from(users)
          .where(
            and(
              eq(users.id, userId),
              sql`${users.status} = ${sql.raw(String(UserStatus.Enable))} and ${users.isDelete} = false`,
            ),
          )
          .limit(1),
      );
    },
    async lockUserForWechatBinding(id: number) {
      return firstRow(
        await db
          .select({
            id: users.id,
            subjectIdentifier: users.subjectIdentifier,
            username: users.username,
            name: users.name,
            password: users.password,
            mobile: users.mobile,
            wxId: users.wxId,
            status: users.status,
          })
          .from(users)
          .where(and(eq(users.id, id), eq(users.isDelete, false)))
          .for("update"),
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
    async resetPasswordForBoundMobile(userId: number, mobile: string, password: string): Promise<boolean> {
      const activeBinding = and(
        eq(users.id, userId),
        eq(users.status, UserStatus.Enable),
        eq(users.isDelete, false),
        eq(users.mobile, mobile),
      );
      const updated = await db
        .update(users)
        .set({ password, accessVersion: nextUserAccessVersion })
        .where(activeBinding)
        .returning({ id: users.id });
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
      const [binding] = await db
        .insert(userWechatExternalBindings)
        .values({ userId, corpId: identity.corpId, openId: identity.openId })
        .onConflictDoNothing({
          target: [userWechatExternalBindings.corpId, userWechatExternalBindings.openId],
          where: isNull(userWechatExternalBindings.revokedAt),
        })
        .returning({ id: userWechatExternalBindings.id });
      if (binding) return { kind: "bound" as const, id: binding.id };
      const existing = await findRegisteredWechatExternalIdentity(identity);
      return existing?.userId === userId ? { kind: "already_bound" as const } : { kind: "binding_conflict" as const };
    },
    async setMobile(userId: number, phoneNumber: string) {
      try {
        return firstRow(
          await db
            .update(users)
            .set({ mobile: phoneNumber })
            .where(and(eq(users.id, userId), eq(users.status, UserStatus.Enable), eq(users.isDelete, false)))
            .returning({ id: users.id }),
        );
      } catch (error) {
        rethrowUserWriteError(error, "mobile");
      }
    },
    async updateEnabledUserStatus(userId: number, status: UserStatus) {
      return (
        firstRow(
          await db
            .update(users)
            .set({ status, accessVersion: status === UserStatus.Enable ? undefined : nextUserAccessVersion })
            .where(and(eq(users.id, userId), eq(users.status, UserStatus.Enable), eq(users.isDelete, false)))
            .returning(),
        ) ?? null
      );
    },
  };
}

export type AuthUserFacts = ReturnType<typeof createAuthUserFacts>;
