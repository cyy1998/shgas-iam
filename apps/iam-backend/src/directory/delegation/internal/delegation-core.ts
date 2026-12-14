import { DomainBusinessError, DomainHttpStatus } from "@backend/directory/domain";
import { UserNotFoundError } from "@backend/directory/domain/user";
import { ClientDelegationStatus, CommonErrorCode, UserStatus } from "@iam/contracts-core";
import type {
  DelegationCreateInput,
  DelegationDetail,
  DelegationSearchInput,
  DelegationUpdateInput,
} from "@iam/contracts-core/delegation";
import {
  DelegationCreateSchema,
  DelegationDetailSchema,
  DelegationSearchSchema,
  DelegationUpdateSchema,
} from "@iam/contracts-core/delegation";
import type { AuditActorType, AuditRequestContext } from "@iam/contracts-directory/audit";
import {
  ClientDelegationConflictError,
  ClientDelegationEndedError,
  ClientDelegationNotFoundError,
  validateClientDelegationCandidate,
} from "../client-delegation";

export type DelegationWriteScope =
  | { kind: "all" }
  | { kind: "client"; clientId: number }
  | { kind: "delegator"; userId: number };
export type DelegationReadScope = DelegationWriteScope | { kind: "delegatee"; userId: number };
export type DelegationSelectorQuery = { purpose: "create" | "filter"; search?: string };
export type DelegationCommandContext = {
  actionPrefix: "admin" | "sso" | "internal";
  actor: {
    actorType: AuditActorType;
    actorUserId?: number | null;
    actorUsername?: string | null;
    actorClientCode?: string | null;
    actorSystemKey?: string | null;
  };
  requestContext?: Partial<AuditRequestContext> | null;
};
export type DelegationAuditEvent = DelegationCommandContext["actor"] &
  Partial<AuditRequestContext> & {
    action: string;
    outcome: "success";
    targetType: "delegation";
    targetId: number;
    details: Record<string, unknown>;
  };

type DelegationSummaries = Pick<DelegationDetail, "delegatorUser" | "delegateeUser" | "client" | "organizationScope">;

type UserSummary = DelegationSummaries["delegatorUser"];
type RelatedSummaries = { [K in Exclude<keyof DelegationSummaries, "delegatorUser">]: DelegationSummaries[K] | null };
export type DelegationRecord = Pick<
  DelegationDetail,
  | "id"
  | "delegatorUserId"
  | "delegateeUserId"
  | "clientId"
  | "organizationScopeId"
  | "startTime"
  | "endTime"
  | "status"
  | "description"
  | "createTime"
  | "updateTime"
>;
type Candidate = Omit<DelegationRecord, "id" | "createTime" | "updateTime">;
export type DelegationRestriction =
  | { field: "clientId" | "delegatorUserId" | "delegateeUserId"; value: number }
  | undefined;
type Period = Pick<DelegationRecord, "startTime" | "endTime">;
export interface DelegationTransaction {
  lockOwner(key: { id: number } | { username: string }): Promise<(UserSummary & { status: UserStatus }) | null>;
  readEnabledReferences(input: {
    delegateeUsername: string;
    clientId?: number;
    orgCode: string;
  }): Promise<RelatedSummaries>;
  readReferences(row: DelegationRecord): Promise<RelatedSummaries>;
  locateOwner(id: number, restriction: DelegationRestriction): Promise<number | null>;
  lockDelegation(id: number, restriction: DelegationRestriction): Promise<DelegationRecord | null>;
  readOpenPeriods(candidate: Candidate, excludeId?: number): Promise<readonly Period[]>;
  insert(candidate: Candidate): Promise<DelegationRecord>;
  update(id: number, patch: DelegationUpdateInput): Promise<DelegationRecord>;
  recordAudit(event: DelegationAuditEvent): Promise<void>;
}

interface DelegationStore {
  transaction<T>(run: (tx: DelegationTransaction) => Promise<T>): Promise<T>;
}

function invalid(message: string): never {
  throw new DomainBusinessError(message, { code: CommonErrorCode.BadRequest, httpStatus: DomainHttpStatus.BadRequest });
}

function restrictionFor(scope: DelegationReadScope): DelegationRestriction {
  switch (scope.kind) {
    case "all":
      return undefined;
    case "client":
      return { field: "clientId", value: scope.clientId };
    case "delegator":
      return { field: "delegatorUserId", value: scope.userId };
    case "delegatee":
      return { field: "delegateeUserId", value: scope.userId };
    default:
      return invalid("委托访问范围无效");
  }
}

function assertWriteScope(scope: DelegationWriteScope) {
  if (scope.kind !== "all" && scope.kind !== "client" && scope.kind !== "delegator") invalid("此范围不允许管理委托");
}

function withinScope(row: DelegationRecord, restriction: DelegationRestriction) {
  return restriction === undefined || row[restriction.field] === restriction.value;
}

function toDelegationDetail(row: DelegationRecord, summaries: DelegationSummaries) {
  return DelegationDetailSchema.parse({
    ...row,
    ...summaries,
    delegatorUsername: summaries.delegatorUser.username,
    delegatorName: summaries.delegatorUser.name,
    delegateeUsername: summaries.delegateeUser.username,
    delegateeName: summaries.delegateeUser.name,
  });
}

async function validateCandidate(tx: DelegationTransaction, candidate: Candidate, excludeId?: number) {
  validateClientDelegationCandidate(candidate);
  if (candidate.status === ClientDelegationStatus.Disable) return;
  const periods = await tx.readOpenPeriods(candidate, excludeId);
  if (periods.some((period) => period.endTime >= candidate.startTime && period.startTime <= candidate.endTime)) {
    throw new ClientDelegationConflictError();
  }
}

export function createDelegationCore(store: DelegationStore) {
  const audit = async (
    tx: DelegationTransaction,
    operation: "create" | "update",
    id: number,
    context: DelegationCommandContext,
    eventDetails: Record<string, unknown>,
  ) => {
    await tx.recordAudit({
      ...context.requestContext,
      ...context.actor,
      action: `${context.actionPrefix}.delegation.${operation}`,
      outcome: "success",
      targetType: "delegation",
      targetId: id,
      details: eventDetails,
    });
  };
  async function create(input: DelegationCreateInput, scope: DelegationWriteScope, context: DelegationCommandContext) {
    const dto = DelegationCreateSchema.parse(input);
    assertWriteScope(scope);
    return store.transaction(async (tx) => {
      const lockedOwner = await tx.lockOwner(
        scope.kind === "delegator"
          ? { id: scope.userId }
          : { username: dto.delegatorUsername ?? invalid("必须指定委托人") },
      );
      if (!lockedOwner || lockedOwner.status !== UserStatus.Enable) invalid("委托人不存在或未启用");
      const { status: _status, ...owner } = lockedOwner;
      if (scope.kind === "delegator" && dto.delegatorUsername !== undefined && dto.delegatorUsername !== owner.username)
        invalid("不能为其他用户创建委托");
      const clientId = scope.kind === "client" ? scope.clientId : dto.clientId;
      const { delegateeUser, client, organizationScope } = await tx.readEnabledReferences({
        delegateeUsername: dto.delegateeUsername,
        clientId,
        orgCode: dto.orgCode,
      });
      if (!delegateeUser) invalid("受托人不存在或未启用");
      if (clientId === undefined) invalid("必须指定应用");
      if (scope.kind === "client" && dto.clientId !== undefined && dto.clientId !== scope.clientId)
        invalid("不能管理其他应用的委托");
      if (!client) invalid("应用不存在或未启用");
      if (!organizationScope) invalid("组织不存在或未启用");
      const candidate = {
        delegatorUserId: owner.id,
        delegateeUserId: delegateeUser.id,
        clientId,
        organizationScopeId: organizationScope.id,
        startTime: dto.startTime,
        endTime: dto.endTime,
        status: ClientDelegationStatus.Enable,
        description: dto.description ?? null,
      };
      await validateCandidate(tx, candidate);
      const row = await tx.insert(candidate);
      const result = toDelegationDetail(row, { delegatorUser: owner, delegateeUser, client, organizationScope });
      await audit(tx, "create", row.id, context, {
        changed: true,
        clientId,
        delegatorUsername: owner.username,
        delegateeUsername: dto.delegateeUsername,
        orgCode: dto.orgCode,
        startTime: dto.startTime,
        endTime: dto.endTime,
      });
      return { changed: true, result };
    });
  }
  async function update(
    id: number,
    input: DelegationUpdateInput,
    scope: DelegationWriteScope,
    context: DelegationCommandContext,
  ): Promise<{ changed: boolean; result: DelegationDetail }>;
  async function update(
    id: number,
    input: DelegationUpdateInput,
    scope: DelegationWriteScope,
    context: DelegationCommandContext,
    options: { includeDetail: false },
  ): Promise<{ changed: boolean }>;
  async function update(
    id: number,
    input: DelegationUpdateInput,
    scope: DelegationWriteScope,
    context: DelegationCommandContext,
    { includeDetail = true }: { includeDetail?: boolean } = {},
  ) {
    const dto = DelegationUpdateSchema.parse(input);
    assertWriteScope(scope);
    const restriction = restrictionFor(scope);
    return store.transaction(async (tx) => {
      const ownerId = await tx.locateOwner(id, restriction);
      if (ownerId === null) throw new ClientDelegationNotFoundError();
      const lockedOwner = await tx.lockOwner({ id: ownerId });
      if (!lockedOwner) throw new UserNotFoundError("委托人不存在");
      const { status: _status, ...owner } = lockedOwner;
      const current = await tx.lockDelegation(id, restriction);
      if (!current || !withinScope(current, restriction)) throw new ClientDelegationNotFoundError();
      if (current.delegatorUserId !== owner.id) throw new Error("Delegation lock owner changed");
      const patch: DelegationUpdateInput = Object.fromEntries(
        Object.entries(dto).filter(([, value]) => value !== undefined),
      );
      const fields = Object.keys(patch);
      let changed = false;
      let row = current;
      if (current.status === ClientDelegationStatus.Disable) {
        if (fields.length !== 1 || dto.status !== ClientDelegationStatus.Disable)
          throw new ClientDelegationEndedError();
      } else {
        if (!fields.length) invalid("更新参数不能为空");
        const candidate = { ...current, ...patch };
        await validateCandidate(tx, candidate, id);
        changed =
          candidate.startTime.getTime() !== current.startTime.getTime() ||
          candidate.endTime.getTime() !== current.endTime.getTime() ||
          candidate.status !== current.status ||
          candidate.description !== current.description;
        if (changed) row = await tx.update(id, patch);
      }

      let result: DelegationDetail | undefined;
      if (includeDetail) {
        const { delegateeUser, client, organizationScope } = await tx.readReferences(row);
        if (delegateeUser && client && organizationScope) {
          result = toDelegationDetail(row, { delegatorUser: owner, delegateeUser, client, organizationScope });
        }
      }
      if (changed || dto.status !== undefined) await audit(tx, "update", id, context, { patch: dto, changed });
      return includeDetail ? { changed, result } : { changed };
    });
  }
  return { create, update };
}

export function prepareDelegationSearch(input: DelegationSearchInput, scope: DelegationReadScope) {
  const query = DelegationSearchSchema.parse(input);
  const restriction = restrictionFor(scope);
  return {
    query,
    restriction,
    includes: (row: DelegationRecord) => withinScope(row, restriction),
    project: (row: DelegationRecord & DelegationSummaries) => toDelegationDetail(row, row),
  };
}
