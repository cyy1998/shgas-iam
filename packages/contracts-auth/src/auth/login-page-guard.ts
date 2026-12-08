import { z } from "zod";

export const CONTINUATION_HANDLE_REGEX = /^[\w-]{43}$/u;
export const ContinuationHandleSchema = z.string().regex(CONTINUATION_HANDLE_REGEX);

export enum LoginPageGuardDecision {
  Continue = "continue",
  Login = "login",
}

export interface LoginPageGuardResult {
  decision: LoginPageGuardDecision;
  clientCode: string;
  clientName: string;
  reauth?: boolean;
}
