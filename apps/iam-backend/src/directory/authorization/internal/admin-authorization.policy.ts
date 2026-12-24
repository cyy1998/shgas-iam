import type {
  AdminEmploymentActionFacts,
  AdminEmploymentAuthorization,
  AdminEmploymentMutationDenial,
} from "@backend/directory/authorization/internal/admin-employment-authorization.type";
import type {
  AdminOperationId,
  AdminOperationInput,
} from "@backend/directory/authorization/internal/admin-operation.registry";
import { ADMIN_OPERATION_REGISTRY } from "@backend/directory/authorization/internal/admin-operation.registry";
import type {
  AdminOrganizationActionFacts,
  AdminOrganizationAuthorization,
  AdminOrganizationMutationDenial,
} from "@backend/directory/authorization/internal/admin-organization-authorization.type";
import type {
  AdminOrganizationResponsibilityActionFacts,
  AdminOrganizationResponsibilityAuthorization,
  AdminOrganizationResponsibilityMutationDenial,
} from "@backend/directory/authorization/internal/admin-organization-responsibility-authorization.type";
import type {
  AdminUserActionFacts,
  AdminUserAuthorization,
  AdminUserMutationDenial,
} from "@backend/directory/authorization/internal/admin-user-authorization.type";
import type {
  AdminActiveEmploymentRoles,
  HrAdministrationScope,
  HrAdministrationScopeResolver,
} from "@backend/directory/authorization/internal/hr-administration-scope.resolver";
import { EmploymentNotFoundError } from "@backend/directory/domain/employment/errors";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { OrganizationResponsibilityAssignmentNotFoundError } from "@backend/directory/domain/organization-responsibility";
import { AuthzForbiddenError } from "@backend/platform/runtime/errors";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import {
  EmploymentStatus,
  isOpenEmploymentStatus,
  OrganizationLevel as OrganizationLevelValue,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationStatus as OrganizationStatusValue,
  UserStatus,
} from "@iam/contracts-core";
import type {
  AdminAuthorizationDecision,
  AdminAuthorizationReasonCode,
  AdminCapabilitySummary,
  AdminEmploymentAllowedActions,
  AdminOrganizationAllowedActions,
  AdminOrganizationResponsibilityAllowedActions,
  AdminUserAllowedActions,
} from "@iam/contracts-directory";
import { ADMIN_MODULE_CODES } from "@iam/contracts-directory";

export interface AdminAuthorizationActor {
  userId: number;
  username: string;
  roles: readonly string[];
  activeEmploymentRoles?: readonly AdminActiveEmploymentRoles[];
}

export interface AdminOperationAuthorization {
  readonly hrAdministrationScope: HrAdministrationScope | null;
}

export interface AdminClientSsoAllowedActions {
  save: boolean;
  selectProtocol: boolean;
  setEnabled: boolean;
  rotateSecret: boolean;
  revokePreviousSecret: boolean;
  revokeAllSecrets: boolean;
}

export interface AdminClientAdmissionAllowedActions {
  save: boolean;
  preview: boolean;
  setEnabled: boolean;
}

export interface AdminSessionManagementAllowedActions {
  revoke: boolean;
}

export interface AdminAuthorizedOperation extends AdminOperationAuthorization {
  readonly actorUserId: number;
  readonly operationId: AdminOperationId;
  readonly isFullAdmin: boolean;
  user(): AdminUserAuthorization;
  employment(): AdminEmploymentAuthorization;
  organization(): AdminOrganizationAuthorization;
  organizationResponsibility(): AdminOrganizationResponsibilityAuthorization;
  capabilitySummary(): AdminCapabilitySummary;
  decideOperation(operationId: AdminOperationId): AdminAuthorizationDecision;
  clientSsoAllowedActions(): AdminClientSsoAllowedActions;
  clientAdmissionAllowedActions(): AdminClientAdmissionAllowedActions;
  sessionManagementAllowedActions(): AdminSessionManagementAllowedActions;
}

interface AdminOperationAuthorizationInput extends AdminOperationInput {
  actor: AdminAuthorizationActor;
  operationId: string;
}

type MemoizeHrScope = (loadScope: () => Promise<HrAdministrationScope | null>) => Promise<HrAdministrationScope | null>;

interface AdminAuthorizationLogger {
  warn: (fields: Record<string, unknown>, message: string) => void;
}

export interface CreateAdminAuthorizationPolicyDeps {
  logger: AdminAuthorizationLogger;
  hrAdministrationScopeResolver: HrAdministrationScopeResolver;
}

const FULL_ADMIN_ROLE_CODE = "iam:admin";
const HR_USER_DOCUMENT_UPDATE_FIELDS = new Set(["name", "mobile", "userType"]);

const allowedDecision = {
  allowed: true,
  reason: null,
} as const satisfies AdminAuthorizationDecision;

const actionNotGrantedDecision = {
  allowed: false,
  reason: "ACTION_NOT_GRANTED",
} as const satisfies AdminAuthorizationDecision;

const resourceOutOfScopeDecision = {
  allowed: false,
  reason: "RESOURCE_OUT_OF_SCOPE",
} as const satisfies AdminAuthorizationDecision;

function isAdminOperationId(operationId: string): operationId is AdminOperationId {
  return Object.hasOwn(ADMIN_OPERATION_REGISTRY, operationId);
}

function hasForbiddenHrUserDocumentField(operationInput: unknown) {
  if (operationInput === null || typeof operationInput !== "object" || Array.isArray(operationInput)) return false;
  const input = operationInput as Record<string, unknown>;
  const patch = Object.hasOwn(input, "data") ? input.data : undefined;
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return false;
  return Object.keys(patch).some((key) => !HR_USER_DOCUMENT_UPDATE_FIELDS.has(key));
}

function hasOrganizationCustomAttributes(input: unknown, operationId: string) {
  if (input === null || typeof input !== "object") return false;
  let payload: unknown = input;
  if (operationId === "admin.organization.update") payload = "data" in input ? input.data : undefined;
  return payload !== null && typeof payload === "object" && Object.hasOwn(payload, "customAttributes");
}

function userAllowedActions(decision: AdminAuthorizationDecision): AdminUserAllowedActions {
  return {
    editProfile: decision,
    unlinkWecom: decision,
    resetPassword: decision,
    changeStatus: decision,
    delete: decision,
    resign: decision,
  };
}

function scopedUserAllowedActions(
  facts: AdminUserActionFacts,
  organizationIds: readonly number[],
): AdminUserAllowedActions {
  const userNotHrManagedDecision = {
    allowed: false,
    reason: "USER_NOT_HR_MANAGED",
  } as const satisfies AdminAuthorizationDecision;
  const userNotEnabledDecision = {
    allowed: false,
    reason: "USER_NOT_ENABLED",
  } as const satisfies AdminAuthorizationDecision;
  const userHasOutOfScopeOpenEmploymentDecision = {
    allowed: false,
    reason: "USER_HAS_OUT_OF_SCOPE_OPEN_EMPLOYMENT",
  } as const satisfies AdminAuthorizationDecision;
  const isHrManaged = !facts.isDelete && facts.openEmploymentOrganizationIds.some((id) => organizationIds.includes(id));
  const editProfile = isHrManaged ? allowedDecision : userNotHrManagedDecision;
  const resetPassword = !isHrManaged
    ? userNotHrManagedDecision
    : facts.status === UserStatus.Enable
      ? allowedDecision
      : userNotEnabledDecision;
  const changeStatus = !isHrManaged
    ? userNotHrManagedDecision
    : facts.openEmploymentOrganizationIds.every((id) => organizationIds.includes(id))
      ? allowedDecision
      : userHasOutOfScopeOpenEmploymentDecision;
  const isCompletedResignation =
    !facts.isDelete &&
    facts.status === UserStatus.Disable &&
    facts.openEmploymentOrganizationIds.length === 0 &&
    facts.endedEmploymentOrganizationIds.some((id) => organizationIds.includes(id));
  const resign = isCompletedResignation
    ? allowedDecision
    : !isHrManaged
      ? userNotHrManagedDecision
      : facts.openEmploymentOrganizationIds.every((id) => organizationIds.includes(id))
        ? allowedDecision
        : userHasOutOfScopeOpenEmploymentDecision;
  return {
    editProfile,
    unlinkWecom: actionNotGrantedDecision,
    resetPassword,
    changeStatus,
    delete: actionNotGrantedDecision,
    resign,
  };
}

function organizationAllowedActions(facts: AdminOrganizationActionFacts): AdminOrganizationAllowedActions {
  const stateNotActionableDecision = {
    allowed: false,
    reason: "RESOURCE_STATE_NOT_ACTIONABLE",
  } as const satisfies AdminAuthorizationDecision;
  const integrityGuardBlockedDecision = {
    allowed: false,
    reason: "INTEGRITY_GUARD_BLOCKED",
  } as const satisfies AdminAuthorizationDecision;
  const unmanageableResponsibilityBlockedDecision = {
    allowed: false,
    reason: "UNMANAGEABLE_RESPONSIBILITY_BLOCKED",
  } as const satisfies AdminAuthorizationDecision;
  const integrityBlocked =
    facts.childrenCount > 0 || facts.employmentCount > 0 || facts.hasOpenResponsibilityAssignment;
  const lifecycleBlocked = facts.employmentCount > 0 || facts.hasOpenResponsibilityAssignment;
  return {
    previewDelete: allowedDecision,
    createChild:
      facts.status === OrganizationStatusValue.Enable && facts.level !== OrganizationLevelValue.Five
        ? allowedDecision
        : stateNotActionableDecision,
    edit: allowedDecision,
    changeStatus:
      facts.status === OrganizationStatusValue.Enable && lifecycleBlocked
        ? facts.hasUnmanageableOpenResponsibilityAssignment
          ? unmanageableResponsibilityBlockedDecision
          : integrityGuardBlockedDecision
        : allowedDecision,
    delete: integrityBlocked
      ? facts.hasUnmanageableOpenResponsibilityAssignment
        ? unmanageableResponsibilityBlockedDecision
        : integrityGuardBlockedDecision
      : allowedDecision,
  };
}

function employmentAllowedActions(facts: AdminEmploymentActionFacts): AdminEmploymentAllowedActions {
  const stateNotActionable = {
    allowed: false,
    reason: "RESOURCE_STATE_NOT_ACTIONABLE",
  } as const satisfies AdminAuthorizationDecision;
  const isOpen = isOpenEmploymentStatus(facts.status);
  return {
    editDescription: isOpen ? allowedDecision : stateNotActionable,
    editPeriod: isOpen ? allowedDecision : stateNotActionable,
    pause: isOpen && facts.status !== EmploymentStatus.Pause ? allowedDecision : stateNotActionable,
    resume: facts.status === EmploymentStatus.Pause ? allowedDecision : stateNotActionable,
    end: isOpen ? allowedDecision : stateNotActionable,
    transfer: !isOpen
      ? stateNotActionable
      : facts.userStatus === UserStatus.Disable
        ? { allowed: false, reason: "USER_DISABLED" }
        : allowedDecision,
    setPrimary: isOpen && !facts.isPrimary ? allowedDecision : stateNotActionable,
    clearPrimary: isOpen && facts.isPrimary ? allowedDecision : stateNotActionable,
  };
}

export function getOrganizationResponsibilityAllowedActions(
  facts: AdminOrganizationResponsibilityActionFacts,
): AdminOrganizationResponsibilityAllowedActions {
  const stateNotActionable = {
    allowed: false,
    reason: "RESOURCE_STATE_NOT_ACTIONABLE",
  } as const satisfies AdminAuthorizationDecision;
  const isOpen = facts.status !== OrganizationResponsibilityAssignmentStatus.Disable;
  return {
    pause: facts.status === OrganizationResponsibilityAssignmentStatus.Enable ? allowedDecision : stateNotActionable,
    resume: facts.status === OrganizationResponsibilityAssignmentStatus.Pause ? allowedDecision : stateNotActionable,
    end: isOpen ? allowedDecision : stateNotActionable,
  };
}

export function createAdminAuthorizationPolicy(deps: CreateAdminAuthorizationPolicyDeps) {
  function hasFullAdminCapability(actor: AdminAuthorizationActor) {
    return actor.roles.includes(FULL_ADMIN_ROLE_CODE);
  }

  function resolveActorHrScope(actor: AdminAuthorizationActor) {
    return deps.hrAdministrationScopeResolver.resolveForActor(actor.userId, {
      preloadedEmployments: actor.activeEmploymentRoles,
    });
  }

  async function resolveAuthorizedHrScope(
    actor: AdminAuthorizationActor,
    resolvedScope?: HrAdministrationScope | null,
  ) {
    if (hasFullAdminCapability(actor)) return null;
    const scope = resolvedScope === undefined ? await resolveActorHrScope(actor) : resolvedScope;
    if (scope === null) throw new AuthzForbiddenError("无管理端操作权限");
    return scope;
  }

  function logMutationDenial(
    actor: AdminAuthorizationActor,
    input: {
      operationId: string;
      resourceType: string;
      resourceIdentifier: string | number | null;
      reason: AdminAuthorizationReasonCode;
    },
  ) {
    deps.logger.warn(
      {
        event: SystemLogEvent.AdminAuthorizationDenied,
        actor: {
          userId: actor.userId,
          username: actor.username,
        },
        action: input.operationId,
        resourceType: input.resourceType,
        resourceIdentifier: input.resourceIdentifier,
        reasonCode: input.reason,
      },
      "admin mutation authorization denied",
    );
  }

  function createUserAuthorization(
    actor: AdminAuthorizationActor,
    scope: HrAdministrationScope | null,
  ): AdminUserAuthorization {
    const denyMutation = (input: AdminUserMutationDenial): never => {
      logMutationDenial(actor, { ...input, resourceType: "user" });
      throw new AuthzForbiddenError("无管理端操作权限");
    };
    return scope === null
      ? {
          kind: "full",
          organizationIds: null,
          getAllowedActions: () => userAllowedActions(allowedDecision),
          denyMutation,
        }
      : {
          kind: "scoped",
          organizationIds: scope.organizationIds,
          getAllowedActions: (facts) => scopedUserAllowedActions(facts, scope.organizationIds),
          denyMutation,
        };
  }

  async function getUserAuthorization(
    actor: AdminAuthorizationActor,
    resolvedScope?: HrAdministrationScope | null,
  ): Promise<AdminUserAuthorization> {
    return createUserAuthorization(actor, await resolveAuthorizedHrScope(actor, resolvedScope));
  }

  function createEmploymentAuthorization(
    actor: AdminAuthorizationActor,
    scope: HrAdministrationScope | null,
  ): AdminEmploymentAuthorization {
    const isOrganizationInScope = (organizationId: number) =>
      scope === null || scope.organizationIds.includes(organizationId);
    const getAllowedActionsForOrganization = (
      organizationId: number,
      facts: AdminEmploymentActionFacts,
    ): AdminEmploymentAllowedActions => {
      if (isOrganizationInScope(organizationId)) return employmentAllowedActions(facts);
      return {
        editDescription: resourceOutOfScopeDecision,
        editPeriod: resourceOutOfScopeDecision,
        pause: resourceOutOfScopeDecision,
        resume: resourceOutOfScopeDecision,
        end: resourceOutOfScopeDecision,
        transfer: resourceOutOfScopeDecision,
        setPrimary: resourceOutOfScopeDecision,
        clearPrimary: resourceOutOfScopeDecision,
      };
    };
    const denyMutation = (input: AdminEmploymentMutationDenial): never => {
      logMutationDenial(actor, { ...input, resourceType: "employment" });
      if (input.concealExistence) throw new EmploymentNotFoundError();
      throw new AuthzForbiddenError("无管理端操作权限");
    };
    const actions = {
      getAllowedActions: employmentAllowedActions,
      isOrganizationInScope,
      getAllowedActionsForOrganization,
      denyMutation,
    };
    return scope === null
      ? {
          kind: "full",
          rootOrganizationIds: null,
          organizationIds: null,
          ...actions,
        }
      : {
          kind: "scoped",
          rootOrganizationIds: scope.rootOrganizationIds,
          organizationIds: scope.organizationIds,
          ...actions,
        };
  }

  async function getEmploymentAuthorization(
    actor: AdminAuthorizationActor,
    resolvedScope?: HrAdministrationScope | null,
  ): Promise<AdminEmploymentAuthorization> {
    return createEmploymentAuthorization(actor, await resolveAuthorizedHrScope(actor, resolvedScope));
  }

  function createOrganizationAuthorization(
    actor: AdminAuthorizationActor,
    scope: HrAdministrationScope | null,
  ): AdminOrganizationAuthorization {
    const denyMutation = (input: AdminOrganizationMutationDenial): never => {
      logMutationDenial(actor, { ...input, resourceType: "organization" });
      if (input.concealExistence) throw new OrganizationNotFoundError();
      throw new AuthzForbiddenError("无管理端操作权限");
    };
    return scope === null
      ? {
          kind: "full",
          rootOrganizationIds: null,
          organizationIds: null,
          getAllowedActions: organizationAllowedActions,
          denyMutation,
        }
      : {
          kind: "scoped",
          rootOrganizationIds: scope.rootOrganizationIds,
          organizationIds: scope.organizationIds,
          getAllowedActions: organizationAllowedActions,
          denyMutation,
        };
  }

  async function getOrganizationAuthorization(
    actor: AdminAuthorizationActor,
    resolvedScope?: HrAdministrationScope | null,
  ): Promise<AdminOrganizationAuthorization> {
    return createOrganizationAuthorization(actor, await resolveAuthorizedHrScope(actor, resolvedScope));
  }

  function createOrganizationResponsibilityAuthorization(
    actor: AdminAuthorizationActor,
    scope: HrAdministrationScope | null,
  ): AdminOrganizationResponsibilityAuthorization {
    const denyMutation = (input: AdminOrganizationResponsibilityMutationDenial): never => {
      logMutationDenial(actor, {
        ...input,
        resourceType: "organizationResponsibilityAssignment",
      });
      if (input.reason === "RESOURCE_OUT_OF_SCOPE") throw new OrganizationResponsibilityAssignmentNotFoundError();
      throw new AuthzForbiddenError("无管理端操作权限");
    };
    if (scope === null) {
      return {
        kind: "full",
        readScope: { kind: "full" },
        getAllowedActions: getOrganizationResponsibilityAllowedActions,
        denyMutation,
      };
    }
    return {
      kind: "scoped",
      readScope: {
        kind: "scoped",
        organizationIds: scope.organizationIds,
      },
      getAllowedActions: getOrganizationResponsibilityAllowedActions,
      denyMutation,
    };
  }

  async function getOrganizationResponsibilityAuthorization(
    actor: AdminAuthorizationActor,
    resolvedScope?: HrAdministrationScope | null,
  ): Promise<AdminOrganizationResponsibilityAuthorization> {
    return createOrganizationResponsibilityAuthorization(actor, await resolveAuthorizedHrScope(actor, resolvedScope));
  }

  async function evaluateOperation(
    actor: AdminAuthorizationActor,
    operationId: AdminOperationId,
    memoizeHrScope?: MemoizeHrScope,
  ): Promise<AdminOperationAuthorization | null> {
    if (hasFullAdminCapability(actor)) return { hrAdministrationScope: null };
    if (!ADMIN_OPERATION_REGISTRY[operationId].allowHrAdmin) return null;
    const loadScope = () => resolveActorHrScope(actor);
    const scope = await (memoizeHrScope === undefined ? loadScope() : memoizeHrScope(loadScope));
    return scope === null ? null : { hrAdministrationScope: scope };
  }

  async function decideOperation({
    actor,
    operationId,
  }: {
    actor: AdminAuthorizationActor;
    operationId: string;
  }): Promise<AdminAuthorizationDecision> {
    if (!isAdminOperationId(operationId)) return actionNotGrantedDecision;
    return (await evaluateOperation(actor, operationId)) === null ? actionNotGrantedDecision : allowedDecision;
  }

  function createCapabilitySummary(
    actor: AdminAuthorizationActor,
    scope: HrAdministrationScope | null,
  ): AdminCapabilitySummary {
    if (hasFullAdminCapability(actor)) {
      return {
        visibleModules: [...ADMIN_MODULE_CODES],
        collectionActions: {
          delegation: { create: allowedDecision },
          user: { create: allowedDecision },
          employment: { create: allowedDecision },
          organization: { createRoot: allowedDecision },
          organizationResponsibility: { create: allowedDecision, manageTypes: allowedDecision },
          position: {
            create: allowedDecision,
            edit: allowedDecision,
            changeStatus: allowedDecision,
            delete: allowedDecision,
          },
        },
      };
    }
    const hasHrCapability = scope !== null;
    return {
      visibleModules: hasHrCapability
        ? ["user", "organization", "organizationResponsibility", "position", "employment"]
        : [],
      collectionActions: {
        delegation: { create: actionNotGrantedDecision },
        user: { create: actionNotGrantedDecision },
        employment: { create: hasHrCapability ? allowedDecision : actionNotGrantedDecision },
        organization: { createRoot: actionNotGrantedDecision },
        organizationResponsibility: {
          manageTypes: actionNotGrantedDecision,
          create: hasHrCapability ? allowedDecision : actionNotGrantedDecision,
        },
        position: {
          create: actionNotGrantedDecision,
          edit: actionNotGrantedDecision,
          changeStatus: actionNotGrantedDecision,
          delete: actionNotGrantedDecision,
        },
      },
    };
  }

  async function getCapabilitySummary(
    actor: AdminAuthorizationActor,
    resolvedScope?: HrAdministrationScope | null,
  ): Promise<AdminCapabilitySummary> {
    const scope =
      resolvedScope === undefined && !hasFullAdminCapability(actor)
        ? await resolveActorHrScope(actor)
        : (resolvedScope ?? null);
    return createCapabilitySummary(actor, scope);
  }

  function createAuthorizedOperation(
    actor: AdminAuthorizationActor,
    operationId: AdminOperationId,
    hrAdministrationScope: HrAdministrationScope | null,
  ): AdminAuthorizedOperation {
    const isFullAdmin = hrAdministrationScope === null;
    function decideAuthorizedOperation(operationId: AdminOperationId): AdminAuthorizationDecision {
      return isFullAdmin || (hrAdministrationScope !== null && ADMIN_OPERATION_REGISTRY[operationId].allowHrAdmin)
        ? allowedDecision
        : actionNotGrantedDecision;
    }

    return {
      operationId,
      actorUserId: actor.userId,
      isFullAdmin,
      hrAdministrationScope,
      user: () => createUserAuthorization(actor, hrAdministrationScope),
      employment: () => createEmploymentAuthorization(actor, hrAdministrationScope),
      organization: () => createOrganizationAuthorization(actor, hrAdministrationScope),
      organizationResponsibility: () => createOrganizationResponsibilityAuthorization(actor, hrAdministrationScope),
      capabilitySummary: () => createCapabilitySummary(actor, hrAdministrationScope),
      decideOperation: decideAuthorizedOperation,
      clientSsoAllowedActions: () => ({
        save: decideAuthorizedOperation("admin.clientSso.save").allowed,
        selectProtocol: decideAuthorizedOperation("admin.clientSso.selectProtocol").allowed,
        setEnabled: decideAuthorizedOperation("admin.clientSso.setEnabled").allowed,
        rotateSecret: decideAuthorizedOperation("admin.clientSso.rotateSecret").allowed,
        revokePreviousSecret: decideAuthorizedOperation("admin.clientSso.revokePreviousSecret").allowed,
        revokeAllSecrets: decideAuthorizedOperation("admin.clientSso.revokeAllSecrets").allowed,
      }),
      clientAdmissionAllowedActions: () => ({
        save: decideAuthorizedOperation("admin.clientAdmission.save").allowed,
        preview: decideAuthorizedOperation("admin.clientAdmission.preview").allowed,
        setEnabled: decideAuthorizedOperation("admin.clientAdmission.setEnabled").allowed,
      }),
      sessionManagementAllowedActions: () => ({
        revoke: decideAuthorizedOperation("admin.sessionManagement.revokeSessions").allowed,
      }),
    };
  }

  async function assertOperationAllowed(
    input: AdminOperationAuthorizationInput,
    memoizeHrScope?: MemoizeHrScope,
  ): Promise<AdminAuthorizedOperation> {
    assertOperationInputAllowed(input);
    const { actor, operationId } = input;
    if (!isAdminOperationId(operationId)) throw new AuthzForbiddenError("无管理端操作权限");
    const authorization = await evaluateOperation(actor, operationId, memoizeHrScope);
    if (authorization !== null)
      return createAuthorizedOperation(actor, operationId, authorization.hrAdministrationScope);

    const operation = ADMIN_OPERATION_REGISTRY[operationId];
    if (operation.type === "mutation") {
      logMutationDenial(actor, {
        operationId,
        resourceType: operation.resourceType,
        resourceIdentifier: operation.resourceIdentifier(input),
        reason: actionNotGrantedDecision.reason,
      });
    }
    throw new AuthzForbiddenError("无管理端操作权限");
  }

  function assertOperationInputAllowed(input: AdminOperationAuthorizationInput) {
    if (hasFullAdminCapability(input.actor)) return;
    const { operationId, operationInput } = input;
    const denied =
      (operationId === "admin.user.update" && hasForbiddenHrUserDocumentField(operationInput)) ||
      ((operationId === "admin.organization.create" || operationId === "admin.organization.update") &&
        hasOrganizationCustomAttributes(operationInput, operationId));
    if (!denied) return;
    const operation = ADMIN_OPERATION_REGISTRY[operationId];
    logMutationDenial(input.actor, {
      operationId: input.operationId,
      resourceType: operation.resourceType,
      resourceIdentifier: operation.resourceIdentifier(input),
      reason: actionNotGrantedDecision.reason,
    });
    throw new AuthzForbiddenError("无管理端操作权限");
  }

  return {
    assertOperationAllowed,
    decideOperation,
    getCapabilitySummary,
    getEmploymentAuthorization,
    getOrganizationAuthorization,
    getOrganizationResponsibilityAuthorization,
    getUserAuthorization,
  };
}

export type AdminAuthorizationPolicy = ReturnType<typeof createAdminAuthorizationPolicy>;
