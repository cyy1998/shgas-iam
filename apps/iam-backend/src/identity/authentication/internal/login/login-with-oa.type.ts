import type { UserType } from "@iam/contracts-core";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import type { LoginResult, LoginSession } from "./login-session";

export interface LoginWithOaInput {
  clientCode: string;
  loginId: string;
  timestamp: string;
  token: string;
  currentSessionToken?: string;
}

export interface LoginWithOaOptions {
  requestContext?: AuditRequestContext;
}

export type LoginWithOaResult = ({ kind: "reused" } & LoginSession) | ({ kind: "authenticated" } & LoginResult);

export interface OaLoginUser {
  id: number;
  subjectIdentifier: string;
  userType: UserType;
}
