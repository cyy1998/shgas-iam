import { expect, it } from "vitest";
import {
  initialResetState,
  resetSmsTarget,
  returnToLoginTarget,
  resetPasswordTransition as transition,
} from "../reset-password-workflow";

const checking = transition(initialResetState, { type: "check" });
const account = { username: "alice", mobile: "138****0000" };
const ready = transition(checking, { type: "checked", ...account });
const result = { passwordReset: true, sessionRevocation: "incomplete", revocationAudit: "failed" } as const;

it("blocks recovery without a bound mobile and clears the warning on edit or retry", () => {
  const missing = transition(checking, { type: "checked", username: "alice", mobile: null });
  expect(transition(missing, { type: "settled" })).toEqual({ step: "lookup", status: "missing" });
  expect(resetSmsTarget(missing)).toBeUndefined();
  expect(transition(missing, { type: "send" })).toEqual(missing);
  expect(transition(missing, { type: "submit" })).toEqual(missing);
  expect(transition(missing, { type: "edit" })).toEqual(initialResetState);
  expect(transition(missing, { type: "check" })).toEqual(checking);
  expect(transition(checking, { type: "settled" })).toEqual(initialResetState);
});

it("keeps the account during SMS and reset retries and isolates cooldowns when going back", () => {
  expect(ready).toEqual({ step: "password", status: "idle", account });
  for (const type of ["send", "submit"] as const) {
    const busy = transition(ready, { type });
    expect(transition(busy, { type: "back" })).toEqual(busy);
    expect(transition(busy, { type: "settled" })).toEqual(ready);
  }
  const back = transition(ready, { type: "back" });
  expect(back).toEqual(initialResetState);
  const other = transition(transition(back, { type: "check" }), { type: "checked", ...account, username: "bob" });
  expect(resetSmsTarget(other)).not.toEqual(resetSmsTarget(ready));
});

it("accepts a result only from a submission and keeps the final session warnings", () => {
  const completed = { type: "completed", result } as const;
  expect(transition(ready, completed)).toEqual(ready);
  const done = transition(transition(ready, { type: "submit" }), completed);
  expect(done).toEqual({ step: "complete", status: "idle", account, result });
  for (const type of ["settled", "submit", "back", "send"] as const) expect(transition(done, { type })).toEqual(done);
});

it("removes usernames and preserves the continuation on return", () => {
  expect(returnToLoginTarget("?username=alice&oidcReturn=xyz&username=bob")).toBe("/login?oidcReturn=xyz");
  expect(returnToLoginTarget("?username=alice")).toBe("/login");
});
