import { expect, test } from "bun:test";
import { authenticationDecision, initialAuthentication } from "../authentication-continuation";

const root = { observedAt: 2000, userSession: { userSessionId: "original", authTime: 1000 } };
const newer = { ...root, userSession: { ...root.userSession, authTime: 2000 } };

test.each([{ prompt: "login" }, { maxAge: 0 }])("only active authentication satisfies %p", (authorization) => {
  const pending = { authorization, authentication: initialAuthentication(authorization) };
  expect(authenticationDecision(pending, null)).toBe("login");
  expect(authenticationDecision(pending, root)).toBe("login");
  expect(authenticationDecision(pending, newer)).toBe("login");
  const authenticated = {
    authorization,
    authentication: { kind: "authenticated" as const, userSessionId: "original" },
  };
  expect(authenticationDecision(authenticated, newer)).toBe("continue");
  expect(authenticationDecision(authenticated, null)).toBe("restart");
  expect(
    authenticationDecision(authenticated, { ...root, userSession: { ...root.userSession, userSessionId: "other" } }),
  ).toBe("restart");
});

test("positive max_age expires while waiting and permits a fresh session", () => {
  const authorization = { maxAge: 1 };
  for (const authentication of [
    initialAuthentication(authorization),
    { kind: "authenticated" as const, userSessionId: "original" },
  ]) {
    const pending = { authorization, authentication };
    expect(authenticationDecision(pending, root)).toBe("continue");
    expect(authenticationDecision(pending, { ...root, observedAt: 2001 })).toBe("login");
    expect(authenticationDecision(pending, newer)).toBe("continue");
  }
});
