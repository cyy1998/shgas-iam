import { type User, UserNotFoundError } from "@backend/directory/domain/user";
import type { LoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import type { SessionKernel } from "@backend/identity/session-kernel";
import { listSessions } from "@backend/identity/session-kernel/postgres";
import { resolvePermittedRootSession } from "@backend/identity/subject-access";
import type { DbClient } from "@backend/platform/db";
import { createPageResult } from "@backend/platform/runtime/pagination";
import { UserStatus } from "@iam/contracts-core";
import {
  type AdminLoginRestrictionListInput,
  type AdminLoginRestrictionListItem,
  type AdminLoginRestrictionListResult,
  AdminSessionAccountStatus,
  type AdminSessionAccountStatusValue,
  type AdminSessionActorContext,
  AdminSessionAuthMethod,
  type AdminSessionAuthMethodValue,
  AdminSessionBrowser,
  AdminSessionDeviceType,
  type AdminSessionListInput,
  type AdminSessionListItem,
  type AdminSessionListResult,
  AdminSessionOperatingSystem,
  type AdminSessionOriginSummary,
} from "./admin-schema";
import { AdminLoginStateUnavailableError } from "./internal/errors";

type AdminActorIdentity = Pick<User, "id" | "username" | "name">;

interface AdminRole {
  readonly roleCode: string;
  readonly clientCode: string | null;
}

export interface AdminPermittedActor extends AdminActorIdentity {
  roles: string[];
  activeEmploymentRoles: readonly {
    readonly organizationId: number;
    readonly roles: readonly AdminRole[];
  }[];
}

interface AdminAccount extends AdminActorIdentity {
  activeEmployments: readonly { id: number; organizationId: number; hasValidCarrier: boolean }[];
}

interface AdminRootResolverDeps {
  kernel: SessionKernel;
  getPermittedAdminActorIdentityBySubjectIdentifier: (subjectIdentifier: string) => Promise<AdminAccount | null>;
  resolveEffectiveRoleDetails: (input: {
    employmentIds: readonly number[];
  }) => Promise<ReadonlyMap<number, readonly AdminRole[]>>;
}

export function createAdminRootResolver(deps: AdminRootResolverDeps) {
  return (token: string) =>
    deps.kernel.run(async (sessions) => {
      const root = await resolvePermittedRootSession(sessions, token);
      if (!root) return null;
      const subjectIdentifier = sessions.subjectIdentifier(root.subject);
      const account = await deps.getPermittedAdminActorIdentityBySubjectIdentifier(subjectIdentifier);
      const user = await resolveAdminActor(account, deps.resolveEffectiveRoleDetails);
      return { user, userSessionId: root.userSession.userSessionId };
    });
}

export async function resolveAdminActor(
  account: AdminAccount | null,
  resolveEffectiveRoleDetails: AdminRootResolverDeps["resolveEffectiveRoleDetails"],
): Promise<AdminPermittedActor> {
  if (account === null) throw new UserNotFoundError("用户不存在");
  const { id, username, name, activeEmployments } = account;
  const rolesByEmployment =
    activeEmployments.length === 0
      ? undefined
      : await resolveEffectiveRoleDetails({
          employmentIds: activeEmployments.map((employment) => employment.id),
        });
  const activeEmploymentRoles = activeEmployments.map((employment) => ({
    organizationId: employment.organizationId,
    roles: (rolesByEmployment?.get(employment.id) ?? []).map(({ roleCode, clientCode }) => ({
      roleCode,
      clientCode,
    })),
  }));
  const roles = [
    ...new Set(
      activeEmployments.flatMap((employment, index) =>
        employment.hasValidCarrier === false
          ? []
          : (activeEmploymentRoles[index]?.roles.map((role) => role.roleCode) ?? []),
      ),
    ),
  ];
  return { id, username, name, roles, activeEmploymentRoles };
}

type SessionInventoryInput = Parameters<typeof listSessions>[1];
type AdminSessionUserSummary = Pick<User, "id" | "username" | "name" | "subjectIdentifier" | "status" | "isDelete">;
type AdminLoginRestrictionState = Awaited<ReturnType<LoginRestriction["listRestrictions"]>>["items"][number];

export interface AdminSessionInventoryItem {
  principalSessionId: string;
  record: AdminSessionListItem["record"];
  user: AdminSessionUserSummary;
  authTime: number;
  expiresAt: number;
  amr: readonly string[];
  origin?: { ip?: string; userAgent?: string };
}

export function createAdminSessionInventory(db: DbClient) {
  return async function listPrincipalSessions(
    input: Omit<SessionInventoryInput, "kind"> & { kind?: SessionInventoryInput["kind"] },
  ): Promise<{ total: number; items: AdminSessionInventoryItem[] }> {
    const page = await listSessions(db, { ...input, kind: input.kind ?? "userSession" });
    return {
      total: page.total,
      items: page.records.map((record) => ({
        principalSessionId: record.userSessionId,
        user: record.user,
        authTime: record.kind === "userSession" ? record.authTime.getTime() : record.authorizedAt.getTime(),
        amr: record.kind === "userSession" ? record.amr : [],
        expiresAt: record.expiresAt.getTime(),
        ...(record.kind === "userSession" && record.origin ? { origin: record.origin } : {}),
        record:
          record.kind === "userSession"
            ? { kind: record.kind }
            : {
                kind: record.kind,
                clientSessionId: record.clientSessionId,
                clientId: record.clientCode,
                protocol: record.protocol,
              },
      })),
    };
  };
}

export interface AdminSessionQueryDeps {
  listPrincipalSessions: ReturnType<typeof createAdminSessionInventory>;
  listRestrictions: LoginRestriction["listRestrictions"];
  getSessionManagementUserSummaries: (userIds: readonly number[]) => Promise<readonly AdminSessionUserSummary[]>;
}

export function createAdminSessionQueries(deps: AdminSessionQueryDeps) {
  async function listSessions(
    input: AdminSessionListInput,
    actor: AdminSessionActorContext,
  ): Promise<AdminSessionListResult> {
    let inventory: Awaited<ReturnType<typeof deps.listPrincipalSessions>>;
    try {
      inventory = await deps.listPrincipalSessions({
        offset: (input.pageNum - 1) * input.pageSize,
        limit: input.pageSize,
        userId: input.userId,
        kind: input.kind,
        userSessionId: input.userSessionId,
      });
    } catch (cause) {
      throw new AdminLoginStateUnavailableError(cause);
    }
    return createPageResult({
      ...input,
      result: inventory.items.map((item) => toAdminSessionListItem(item, actor)),
      total: inventory.total,
    });
  }

  async function listLoginRestrictions(
    input: AdminLoginRestrictionListInput,
  ): Promise<AdminLoginRestrictionListResult> {
    let inventory: Awaited<ReturnType<typeof deps.listRestrictions>>;
    try {
      inventory = await deps.listRestrictions({
        offset: (input.pageNum - 1) * input.pageSize,
        limit: input.pageSize,
        userId: input.userId,
      });
    } catch (cause) {
      throw new AdminLoginStateUnavailableError(cause);
    }
    const userIds = [...new Set(inventory.items.map((item) => item.userId))];
    const userSummaries = userIds.length === 0 ? [] : await deps.getSessionManagementUserSummaries(userIds);
    const usersById = new Map(userSummaries.map((user) => [user.id, user]));

    return createPageResult({
      ...input,
      result: inventory.items.map((item) => toAdminLoginRestrictionListItem(item, usersById)),
      total: inventory.total,
    });
  }

  return { listLoginRestrictions, listSessions };
}

export type AdminSessionQueries = ReturnType<typeof createAdminSessionQueries>;

function toAdminSessionListItem(
  item: AdminSessionInventoryItem,
  actor: AdminSessionActorContext,
): AdminSessionListItem {
  const { user } = item;

  return {
    principalSessionId: item.principalSessionId,
    record: item.record,
    user: {
      id: user.id,
      subjectId: user.subjectIdentifier,
      username: user.username,
      name: user.name,
      accountStatus: toAccountStatus(user),
    },
    authMethods: normalizeAuthMethods(item.amr),
    authTime: item.authTime,
    expiresAt: item.expiresAt,
    origin: summarizeOrigin(item.origin),
    isCurrentSession: item.record.kind === "userSession" && actor.principalSessionId === item.principalSessionId,
    isCurrentUser: user.id === actor.actorUserId,
  };
}

function toAdminLoginRestrictionListItem(
  item: AdminLoginRestrictionState,
  usersById: ReadonlyMap<number, AdminSessionUserSummary>,
): AdminLoginRestrictionListItem {
  const user = usersById.get(item.userId);
  return {
    user: {
      id: item.userId,
      username: user?.username ?? null,
      name: user?.name ?? null,
      accountStatus: toAccountStatus(user),
    },
    cause: item.cause,
    triggerMethod: item.triggerMethod,
    restrictedUntil: item.restrictedUntil,
    remainingSeconds: item.remainingSeconds,
  };
}

function toAccountStatus(user: AdminSessionUserSummary | undefined): AdminSessionAccountStatusValue {
  if (!user) return AdminSessionAccountStatus.Unknown;
  if (user.isDelete) return AdminSessionAccountStatus.Deleted;
  if (user.status === UserStatus.Enable) return AdminSessionAccountStatus.Normal;
  if (user.status === UserStatus.Pause) return AdminSessionAccountStatus.Paused;
  if (user.status === UserStatus.Disable) return AdminSessionAccountStatus.Ended;
  return AdminSessionAccountStatus.Unknown;
}

function normalizeAuthMethods(amr: readonly string[]): AdminSessionAuthMethodValue[] {
  const methods = new Set<AdminSessionAuthMethodValue>();
  for (const rawMethod of amr) {
    const method = rawMethod.trim().toLowerCase();
    if (method === "pwd") methods.add(AdminSessionAuthMethod.Password);
    else if (method === "sms") methods.add(AdminSessionAuthMethod.Mobile);
    else if (method === "oa") methods.add(AdminSessionAuthMethod.Oa);
    else if (method === "wechat") methods.add(AdminSessionAuthMethod.Wechat);
    else methods.add(AdminSessionAuthMethod.Unknown);
  }
  return methods.size === 0 ? [AdminSessionAuthMethod.Unknown] : [...methods];
}

function summarizeOrigin(origin: AdminSessionInventoryItem["origin"]): AdminSessionOriginSummary | null {
  if (!origin) return null;
  const userAgent = origin.userAgent?.toLowerCase() ?? "";

  return {
    ip: origin.ip ?? null,
    deviceType: classifyDeviceType(userAgent),
    operatingSystem: classifyOperatingSystem(userAgent),
    browser: classifyBrowser(userAgent),
  };
}

function classifyDeviceType(userAgent: string) {
  if (!userAgent) return AdminSessionDeviceType.Unknown;
  if (/ipad|tablet|kindle|playbook|silk/.test(userAgent) || (/android/.test(userAgent) && !/mobile/.test(userAgent))) {
    return AdminSessionDeviceType.Tablet;
  }
  if (/iphone|ipod|mobile|android/.test(userAgent)) return AdminSessionDeviceType.Mobile;
  if (/windows|macintosh|cros|x11|linux/.test(userAgent)) return AdminSessionDeviceType.Desktop;
  return AdminSessionDeviceType.Unknown;
}

function classifyOperatingSystem(userAgent: string) {
  if (/iphone|ipad|ipod|cpu (?:iphone )?os/.test(userAgent)) return AdminSessionOperatingSystem.Ios;
  if (/android/.test(userAgent)) return AdminSessionOperatingSystem.Android;
  if (/windows/.test(userAgent)) return AdminSessionOperatingSystem.Windows;
  if (/macintosh|mac os x/.test(userAgent)) return AdminSessionOperatingSystem.Macos;
  if (/linux|x11/.test(userAgent)) return AdminSessionOperatingSystem.Linux;
  return AdminSessionOperatingSystem.Unknown;
}

function classifyBrowser(userAgent: string) {
  if (/micromessenger/.test(userAgent)) return AdminSessionBrowser.Wechat;
  if (/edg(?:e|a|ios)?\//.test(userAgent)) return AdminSessionBrowser.Edge;
  if (/firefox|fxios/.test(userAgent)) return AdminSessionBrowser.Firefox;
  if (/chrome|crios/.test(userAgent)) return AdminSessionBrowser.Chrome;
  if (/safari/.test(userAgent)) return AdminSessionBrowser.Safari;
  return AdminSessionBrowser.Other;
}
