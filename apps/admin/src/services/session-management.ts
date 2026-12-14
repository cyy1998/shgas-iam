import {
  classifySessionManagementError,
  SessionManagementError,
  type SessionManagementOperation,
} from "@admin/domain/session-management";
import { apiClient } from "@admin/lib/api-client";
import { readRpcErrorData } from "@admin/lib/rpc-error";
import type { AppRouter } from "@iam/contracts-directory/admin-router";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";

type SessionManagementInputs = inferRouterInputs<AppRouter>["admin"]["sessionManagement"];
type SessionManagementOutputs = inferRouterOutputs<AppRouter>["admin"]["sessionManagement"];

export type SessionListInput = SessionManagementInputs["listSessions"];
export type SessionListResult = SessionManagementOutputs["listSessions"];
export type SessionListItem = SessionListResult["result"][number];
export type LoginRestrictionListInput = SessionManagementInputs["listLoginRestrictions"];
export type LoginRestrictionListResult = SessionManagementOutputs["listLoginRestrictions"];
export type LoginRestrictionListItem = LoginRestrictionListResult["result"][number];
export type LoginRestrictionReleaseInput = SessionManagementInputs["releaseLoginRestriction"];
export type LoginRestrictionReleaseResult = SessionManagementOutputs["releaseLoginRestriction"];
export type SessionRevokeInput = SessionManagementInputs["revokeSessions"];
export type SessionRevokeResult = SessionManagementOutputs["revokeSessions"];

async function runSessionManagementRequest<T>(operation: SessionManagementOperation, request: () => Promise<T>) {
  try {
    return await request();
  } catch (cause) {
    const { kind, message } = classifySessionManagementError(operation, readRpcErrorData(cause)?.serviceCode);
    throw new SessionManagementError(kind, message, cause);
  }
}

export function listSessions(input: SessionListInput) {
  return runSessionManagementRequest("listSessions", () => apiClient.admin.sessionManagement.listSessions.query(input));
}

export function listLoginRestrictions(input: LoginRestrictionListInput) {
  return runSessionManagementRequest("listLoginRestrictions", () =>
    apiClient.admin.sessionManagement.listLoginRestrictions.query(input),
  );
}

export function releaseLoginRestriction(input: LoginRestrictionReleaseInput) {
  return runSessionManagementRequest("releaseLoginRestriction", () =>
    apiClient.admin.sessionManagement.releaseLoginRestriction.mutate(input),
  );
}

export function revokeSessions(input: SessionRevokeInput) {
  return runSessionManagementRequest("revokeSessions", () =>
    apiClient.admin.sessionManagement.revokeSessions.mutate(input),
  );
}
