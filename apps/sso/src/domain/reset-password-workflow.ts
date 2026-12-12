import type { PasswordResetResult } from "@iam/contracts-auth";

type Account = { username: string; mobile: string };

type ResetState =
  | { step: "lookup"; status: "idle" | "checking" | "missing" }
  | { step: "password"; status: "idle" | "sending" | "submitting"; account: Account }
  | { step: "complete"; status: "idle"; account: Account; result: PasswordResetResult };

type ResetEvent =
  | { type: "edit" | "check" | "back" | "send" | "submit" | "settled" }
  | { type: "checked"; username: string; mobile: string | null }
  | { type: "completed"; result: PasswordResetResult };

export const initialResetState: ResetState = { step: "lookup", status: "idle" };

export function resetPasswordTransition(state: ResetState, event: ResetEvent): ResetState {
  if (state.step === "complete") return state;
  if (state.step === "lookup") {
    if (state.status === "checking") {
      if (event.type === "settled") return initialResetState;
      if (event.type !== "checked") return state;
      return event.mobile
        ? { step: "password", status: "idle", account: { username: event.username, mobile: event.mobile } }
        : { step: "lookup", status: "missing" };
    }
    if (event.type === "edit") return initialResetState;
    if (event.type === "check") return { step: "lookup", status: "checking" };
    return state;
  }
  if (state.status === "idle") {
    if (event.type === "back") return initialResetState;
    if (event.type === "send") return { ...state, status: "sending" };
    if (event.type === "submit") return { ...state, status: "submitting" };
    return state;
  }
  if (event.type === "completed" && state.status === "submitting") {
    return { step: "complete", status: "idle", account: state.account, result: event.result };
  }
  return event.type === "settled" ? { ...state, status: "idle" } : state;
}

export function resetSmsTarget(state: ResetState) {
  if (state.step === "lookup") return;
  return JSON.stringify([state.account.username, state.account.mobile]);
}

export function returnToLoginTarget(search: string) {
  const params = new URLSearchParams(search);
  params.delete("username");
  const query = params.toString();
  return query ? `/login?${query}` : "/login";
}
