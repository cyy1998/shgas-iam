import { applyCustomAttributePatch } from "@backend/directory/domain/custom-attributes/custom-attribute.rules";
import type { UserCreateDto } from "@backend/directory/domain/user";
import { compactUpdate, firstRow, ilikeContainsIf, inArrayIf } from "@backend/platform/db/query-utils";
import {
  clientDelegations,
  customAttributeDefinitions,
  employments,
  organizationClosures,
  organizations,
  positions,
  users,
  userWechatExternalBindings,
} from "@backend/platform/db/schema/public";
import { BadRequestError } from "@backend/platform/runtime/errors";
import type { SqlSession } from "@backend/platform/unit-of-work";
import { ClientDelegationStatus, EmploymentStatus, OPEN_EMPLOYMENT_STATUSES, UserStatus } from "@iam/contracts-core";
import type { CustomAttributePatch, CustomAttributeValues } from "@iam/contracts-core/custom-attributes";
import type { SQL } from "drizzle-orm";
import { and, count, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import type { UserPaginationQueryDto, UserUpdateDto } from "./admin-schema";
import { createUserStore, nextUserAccessVersion, rethrowUserWriteError } from "./records";

const sessionUserColumns = {
  id: users.id,
  subjectIdentifier: users.subjectIdentifier,
  username: users.username,
  name: users.name,
  status: users.status,
  isDelete: users.isDelete,
};

export function createUserFacts(db: Pick<SqlSession, "query" | "select" | "selectDistinct" | "update" | "insert">) {
  const shared = createUserStore(db);
  const buildPermittedAdminActorIdentityQuery = () =>
    db
      .select({
        id: users.id,
        username: users.username,
        name: users.name,
        employmentId: employments.id,
        organizationId: employments.orgId,
        hasValidCarrier: sql<boolean>`(${organizations.id} is not null and ${organizationClosures.descendantId} is not null and ${positions.id} is not null)`,
      })
      .from(users)
      .leftJoin(
        employments,
        and(
          eq(employments.userId, users.id),
          sql`${employments.status} = ${sql.raw(String(EmploymentStatus.Enable))} and ${employments.isDelete} = false`,
        ),
      )
      .leftJoin(organizations, and(eq(organizations.id, employments.orgId), sql`${organizations.isDelete} = false`))
      .leftJoin(
        organizationClosures,
        and(
          eq(organizationClosures.ancestorId, organizations.id),
          eq(organizationClosures.descendantId, organizations.id),
          sql`${organizationClosures.depth} = 0`,
        ),
      )
      .leftJoin(positions, eq(positions.id, employments.posId))
      .where(eq(users.subjectIdentifier, sql.placeholder("subjectIdentifier")))
      .prepare("iam_admin_actor_identity_by_subject");
  let permittedAdminActorIdentityQuery: ReturnType<typeof buildPermittedAdminActorIdentityQuery> | undefined;
  async function getEmploymentOrganizationIds(userId: number, statusCondition: SQL) {
    const rows = await db
      .selectDistinct({ organizationId: employments.orgId })
      .from(employments)
      .where(and(eq(employments.userId, userId), eq(employments.isDelete, false), statusCondition))
      .orderBy(employments.orgId);
    return rows.map((row) => row.organizationId);
  }

  return {
    getAnyUserByUsername: shared.getAnyUserByUsername,
    lockUserByUsername: shared.lockUserByUsername,
    setPassword: shared.setPassword,
    async prepareCustomAttributeWrite(current: CustomAttributeValues, patch?: CustomAttributePatch) {
      if (patch === undefined || Object.keys(patch).length === 0) return { values: current, changes: [] };
      const { code, entityType } = customAttributeDefinitions;
      const definitions = await db
        .select()
        .from(customAttributeDefinitions)
        .where(and(eq(entityType, "user"), inArray(code, Object.keys(patch))))
        .orderBy(code)
        .for("share");
      const result = applyCustomAttributePatch(current, patch, definitions);
      if (!result.valid) throw new BadRequestError(`自定义属性 ${result.code} 不可填写或取值无效`);
      return result;
    },
    async getSessionManagementUserSummaries(userIds: readonly number[]) {
      if (userIds.length === 0) return [];
      return await db
        .select(sessionUserColumns)
        .from(users)
        .where(inArray(users.id, [...userIds]));
    },
    async getSessionManagementUserSummariesBySubjectIdentifiers(subjectIdentifiers: readonly string[]) {
      if (subjectIdentifiers.length === 0) return [];
      return await db
        .select(sessionUserColumns)
        .from(users)
        .where(inArray(users.subjectIdentifier, [...subjectIdentifiers]));
    },
    async unlinkWecom(userId: number) {
      return firstRow(
        await db
          .update(users)
          .set({ wxId: null })
          .where(and(eq(users.id, userId), eq(users.isDelete, false)))
          .returning(),
      );
    },
    async listWecomExternalBindings(userId: number) {
      const { id, openId, createTime, revokedAt } = userWechatExternalBindings;
      return await db
        .select({
          id,
          maskedOpenId: sql<string>`CASE WHEN char_length(${openId}) > 4 THEN '••••' || right(${openId}, 4) ELSE '••••' END`,
          createTime,
        })
        .from(userWechatExternalBindings)
        .where(and(eq(userWechatExternalBindings.userId, userId), isNull(revokedAt)))
        .orderBy(id);
    },
    async lockWecomExternalBinding(userId: number, bindingId: number) {
      return firstRow(
        await db
          .select({ revokedAt: userWechatExternalBindings.revokedAt })
          .from(userWechatExternalBindings)
          .where(and(eq(userWechatExternalBindings.userId, userId), eq(userWechatExternalBindings.id, bindingId)))
          .for("update"),
      );
    },
    async revokeWecomExternalBinding(userId: number, bindingId: number) {
      const changed = await db
        .update(userWechatExternalBindings)
        .set({ revokedAt: sql`statement_timestamp()` })
        .where(
          and(
            eq(userWechatExternalBindings.userId, userId),
            eq(userWechatExternalBindings.id, bindingId),
            isNull(userWechatExternalBindings.revokedAt),
          ),
        )
        .returning({ id: userWechatExternalBindings.id });
      return changed.length > 0;
    },
    async revokeAllWecomExternalBindings(userId: number) {
      await db
        .update(userWechatExternalBindings)
        .set({ revokedAt: sql`statement_timestamp()` })
        .where(and(eq(userWechatExternalBindings.userId, userId), isNull(userWechatExternalBindings.revokedAt)));
    },
    async getUserByUsernameForAdmin(username: string) {
      return (
        (await db.query.users.findFirst({
          where: {
            username,
            isDelete: false,
          },
        })) ?? null
      );
    },
    getOpenEmploymentOrganizationIdsByUserId: (userId: number) =>
      getEmploymentOrganizationIds(userId, inArray(employments.status, OPEN_EMPLOYMENT_STATUSES)),
    async getResignationEmploymentOrganizations(userId: number) {
      const isEnded = sql<boolean>`${employments.status} = ${EmploymentStatus.Disable}`.mapWith(Boolean);
      return db
        .selectDistinct({ organizationId: employments.orgId, isEnded })
        .from(employments)
        .where(
          and(
            eq(employments.userId, userId),
            eq(employments.isDelete, false),
            inArray(employments.status, [...OPEN_EMPLOYMENT_STATUSES, EmploymentStatus.Disable]),
          ),
        )
        .orderBy(employments.orgId);
    },
    async getPermittedAdminActorIdentityBySubjectIdentifier(subjectIdentifier: string) {
      permittedAdminActorIdentityQuery ??= buildPermittedAdminActorIdentityQuery();
      const rows = await permittedAdminActorIdentityQuery.execute({ subjectIdentifier });
      const [account] = rows;
      if (account === undefined) return null;
      return {
        id: account.id,
        username: account.username,
        name: account.name,
        activeEmployments: rows.flatMap(({ employmentId, organizationId, hasValidCarrier }) =>
          employmentId === null || organizationId === null
            ? []
            : [{ id: employmentId, organizationId, hasValidCarrier }],
        ),
      };
    },
    async searchUsersFuzzyPaged(userPaginationQueryDto: UserPaginationQueryDto) {
      const { pageNum, pageSize } = userPaginationQueryDto;
      const where = usersFuzzyWhere(userPaginationQueryDto);
      const [rows, totalRows] = await Promise.all([
        db
          .select()
          .from(users)
          .where(where)
          .orderBy(users.orderNum, users.id)
          .limit(pageSize)
          .offset((pageNum - 1) * pageSize),
        db.select({ value: count() }).from(users).where(where),
      ]);
      return { rows, total: firstRow(totalRows)?.value ?? 0 };
    },
    async updateUserByUsername(
      username: string,
      data: Omit<UserUpdateDto, "customAttributes"> & { customAttributes?: CustomAttributeValues },
    ) {
      try {
        return firstRow(
          await db
            .update(users)
            .set(
              compactUpdate({
                name: data.name,
                mobile: data.mobile,
                userType: data.userType,
                status: data.status,
                accessVersion:
                  data.status !== undefined && data.status !== UserStatus.Enable ? nextUserAccessVersion : undefined,
                orderNum: data.orderNum,
                customAttributes: data.customAttributes,
              }),
            )
            .where(and(eq(users.username, username), eq(users.isDelete, false)))
            .returning(),
        );
      } catch (error) {
        rethrowUserWriteError(error, "admin");
      }
    },
    async softDeleteUserByUsername(username: string) {
      return firstRow(
        await db
          .update(users)
          .set({ isDelete: true, accessVersion: nextUserAccessVersion })
          .where(and(eq(users.username, username), eq(users.isDelete, false)))
          .returning(),
      );
    },
    async getDeletionBlockers(userId: number) {
      const openEmployment = db
        .select({ id: employments.id })
        .from(employments)
        .where(
          and(
            eq(employments.userId, userId),
            eq(employments.isDelete, false),
            inArray(employments.status, OPEN_EMPLOYMENT_STATUSES),
          ),
        );
      const openDelegation = db
        .select({ id: clientDelegations.id })
        .from(clientDelegations)
        .where(
          and(
            inArray(clientDelegations.status, [ClientDelegationStatus.Enable, ClientDelegationStatus.Pause]),
            or(eq(clientDelegations.delegatorUserId, userId), eq(clientDelegations.delegateeUserId, userId)),
          ),
        );
      const [blockers] = await db
        .select({
          hasOpenEmployment: exists(openEmployment).mapWith(Boolean),
          hasOpenDelegation: exists(openDelegation).mapWith(Boolean),
        })
        .from(sql`(select 1) as probe`);
      if (!blockers) throw new Error("User deletion blockers returned no row");
      return blockers;
    },
    setUserForAdmin(
      userCreateDto: UserCreateDto & { subjectIdentifier: string; customAttributes?: CustomAttributeValues },
    ) {
      return shared.setUser(userCreateDto, "admin");
    },
  };
}

export type UserFacts = ReturnType<typeof createUserFacts>;

function usersFuzzyWhere(userPaginationQueryDto: UserPaginationQueryDto) {
  const text = userPaginationQueryDto.conditions.fuzzyConditions.text;
  return and(
    text !== undefined
      ? or(
          ilikeContainsIf(users.username, text),
          ilikeContainsIf(users.name, text),
          ilikeContainsIf(users.mobile, text),
          ilikeContainsIf(users.wxId, text),
        )
      : undefined,
    inArrayIf(users.userType, userPaginationQueryDto.conditions.exactConditions.userTypes),
    inArrayIf(users.username, userPaginationQueryDto.conditions.exactConditions.usernames),
    inArrayIf(users.mobile, userPaginationQueryDto.conditions.exactConditions.phones),
    inArrayIf(users.wxId, userPaginationQueryDto.conditions.exactConditions.wxIds),
    inArrayIf(users.status, userPaginationQueryDto.conditions.exactConditions.statuses),
    eq(users.isDelete, false),
  );
}
