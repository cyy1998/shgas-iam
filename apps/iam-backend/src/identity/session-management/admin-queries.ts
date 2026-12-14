import { type User, UserNotFoundError } from "@backend/directory/domain/user";
import type { LoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import type { SessionKernel } from "@backend/identity/session-kernel";
import {
  type createSubjectAccessOperations,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access/operation";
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

interface AdminAccountQueryDeps {
  getPermittedAdminActorIdentityBySubjectIdentifier: (subjectIdentifier: string) => Promise<AdminAccount | null>;
  resolveEffectiveRoleDetails: (input: {
    employmentIds: readonly number[];
  }) => Promise<ReadonlyMap<number, readonly AdminRole[]>>;
}

export function createAdminAccountQueries(deps: AdminAccountQueryDeps) {
  async function getUserDetailForPermittedAdmin(
    operation: SubjectAccessOperation,
    subjectIdentifier: string,
  ): Promise<AdminPermittedActor> {
    requireSubjectAccessOperation(operation).requirePermission(subjectIdentifier);
    const account = await deps.getPermittedAdminActorIdentityBySubjectIdentifier(subjectIdentifier);
    if (account === null) throw new UserNotFoundError("用户不存在");
    const { id, username, name, activeEmployments } = account;
    const rolesByEmployment =
      activeEmployments.length === 0
        ? undefined
        : await deps.resolveEffectiveRoleDetails({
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
    requireSubjectAccessOperation(operation).requirePermission(subjectIdentifier);
    return { id, username, name, roles, activeEmploymentRoles };
  }

  return { getUserDetailForPermittedAdmin };
}

export type AdminAccountQueries = ReturnType<typeof createAdminAccountQueries>;

type SessionInventoryInput = Parameters<
  ReturnType<SessionKernel<SubjectAccessOperation>["forOperation"]>["listSessions"]
>[0];
type AdminSessionUserSummary = Pick<User, "id" | "username" | "name" | "subjectIdentifier" | "status" | "isDelete">;
type AdminLoginRestrictionState = Awaited<ReturnType<LoginRestriction["listRestrictions"]>>["items"][number];

export interface AdminSessionInventoryItem {
  principalSessionId: string;
  record?: AdminSessionListItem["record"];
  principal: { subjectId: string };
  authTime: number;
  expiresAt: number;
  amr: readonly string[];
  origin?: { ip?: string; userAgent?: string };
}

export function createAdminSessionInventory(
  kernel: SessionKernel<SubjectAccessOperation>,
  operations: Pick<ReturnType<typeof createSubjectAccessOperations>, "run">,
) {
  return async function listPrincipalSessions(
    input: Omit<SessionInventoryInput, "kind"> & { kind?: SessionInventoryInput["kind"] },
  ): Promise<{ total: number; items: AdminSessionInventoryItem[] }> {
    return await operations.run(async (operation) => {
      const page = await kernel.forOperation(operation).listSessions({
        kind: input.kind ?? "userSession",
        subjectIdentifier: input.subjectIdentifier,
        userSessionId: input.userSessionId,
        offset: input.offset,
        limit: input.limit,
      });
      return {
        total: page.total,
        items: page.records.map((record) => ({
          principalSessionId: record.userSessionId,
          principal: { subjectId: record.subjectIdentifier },
          authTime: record.kind === "userSession" ? record.authTime : record.authorizedAt,
          amr: record.kind === "userSession" ? record.amr : [],
          expiresAt: record.expiresAt,
          ...(record.kind === "userSession" && record.origin ? { origin: record.origin } : {}),
          record: {
            kind: record.kind,
            identity: {
              kind: record.kind,
              id: record.kind === "userSession" ? record.userSessionId : record.clientSessionId,
              instance: record.instance,
              userSessionId: record.userSessionId,
              subjectIdentifier: record.subjectIdentifier,
              ...(record.kind === "clientSession" ? { clientId: record.clientId } : {}),
            },
            ...(record.kind === "clientSession" ? { clientId: record.clientId, protocol: record.protocol } : {}),
          },
        })),
      };
    });
  };
}

export interface AdminSessionQueryDeps {
  listPrincipalSessions: ReturnType<typeof createAdminSessionInventory>;
  listRestrictions: LoginRestriction["listRestrictions"];
  getSessionManagementUserSummaries: (userIds: readonly number[]) => Promise<readonly AdminSessionUserSummary[]>;
  getSessionManagementUserSummariesBySubjectIdentifiers: (
    subjectIdentifiers: readonly string[],
  ) => Promise<readonly AdminSessionUserSummary[]>;
}

export function createAdminSessionQueries(deps: AdminSessionQueryDeps) {
  async function listSessions(
    input: AdminSessionListInput,
    actor: AdminSessionActorContext,
  ): Promise<AdminSessionListResult> {
    const filteredUser =
      input.userId === undefined ? undefined : (await deps.getSessionManagementUserSummaries([input.userId]))[0];
    if (input.userId !== undefined && filteredUser === undefined) {
      return createPageResult({ ...input, result: [], total: 0 });
    }

    let inventory: Awaited<ReturnType<typeof deps.listPrincipalSessions>>;
    try {
      inventory = await deps.listPrincipalSessions({
        offset: (input.pageNum - 1) * input.pageSize,
        limit: input.pageSize,
        subjectIdentifier: filteredUser?.subjectIdentifier,
        kind: input.kind,
        userSessionId: input.userSessionId,
      });
    } catch (cause) {
      throw new AdminLoginStateUnavailableError(cause);
    }
    const subjectIdentifiers = uniqueSubjectIdentifiers(inventory.items);
    const userSummaries =
      subjectIdentifiers.length === 0
        ? []
        : await deps.getSessionManagementUserSummariesBySubjectIdentifiers(subjectIdentifiers);
    const usersBySubjectIdentifier = new Map(userSummaries.map((user) => [user.subjectIdentifier, user]));

    return createPageResult({
      ...input,
      result: inventory.items.map((item) => toAdminSessionListItem(item, usersBySubjectIdentifier, actor)),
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
  usersBySubjectIdentifier: ReadonlyMap<string, AdminSessionUserSummary>,
  actor: AdminSessionActorContext,
): AdminSessionListItem {
  const user = usersBySubjectIdentifier.get(item.principal.subjectId);

  return {
    principalSessionId: item.principalSessionId,
    ...(item.record ? { record: item.record } : {}),
    user: {
      id: user?.id ?? null,
      subjectId: item.principal.subjectId,
      username: user?.username ?? null,
      name: user?.name ?? null,
      accountStatus: toAccountStatus(user),
    },
    authMethods: normalizeAuthMethods(item.amr),
    authTime: item.authTime,
    expiresAt: item.expiresAt,
    origin: summarizeOrigin(item.origin),
    isCurrentSession: item.record?.kind !== "clientSession" && actor.principalSessionId === item.principalSessionId,
    isCurrentUser: user?.id === actor.actorUserId,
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

function uniqueSubjectIdentifiers(items: readonly AdminSessionInventoryItem[]) {
  return [...new Set(items.map((item) => item.principal.subjectId))];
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
