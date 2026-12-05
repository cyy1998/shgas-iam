import { expect, mock, test } from "bun:test";
import type { CapturedSession } from "@backend/identity/session-kernel";
import { AdminLoginStateUnavailableError } from "@backend/identity/session-management/internal/errors";
import type { SubjectAccessRevocationSummary } from "@backend/identity/subject-access";
import { captureRejection } from "@iam/test-support/assertions";
import { createAdminLifecycleRevocation } from "../internal/lifecycle";

const empty: SubjectAccessRevocationSummary = {
  userSessionsTerminated: 0,
  clientSessionsTerminated: 0,
  results: [],
  unfinished: [],
};
const target: CapturedSession = {
  kind: "userSession",
  id: "root",
  instance: "instance",
  subjectIdentifier: "subject",
  userSessionId: "root",
};
const input = { userId: 1, subjectIdentifier: "subject", reason: "user_disabled" } as const;

function fixture() {
  const revokeUserSessions = mock(async () => empty);
  const executeCapturedSessions = mock(async () => empty);
  const logError = mock(() => {});
  const lifecycle = createAdminLifecycleRevocation(
    {
      revokeUserSessions,
      executeCapturedSessions,
      revokeClientSessions: async () => empty,
      revokePrincipalSession: async () => empty,
      revokeForPasswordReset: async () => ({ status: "completed", batch: empty }),
    },
    { error: logError },
  );
  return { lifecycle, revokeUserSessions, logError };
}

test("treats a fulfilled but unfinished batch as unavailable and logs only counts", async () => {
  const { lifecycle, revokeUserSessions, logError } = fixture();
  revokeUserSessions.mockResolvedValueOnce({
    ...empty,
    results: [{ status: "unknown", target }],
    unfinished: [target],
  });
  expect(await captureRejection(lifecycle.revokeUserSessions(input))).toBeInstanceOf(AdminLoginStateUnavailableError);
  expect(logError).toHaveBeenCalledWith(
    { userSessionsTerminated: 0, clientSessionsTerminated: 0, failed: 0, unknown: 1 },
    expect.any(String),
  );
});
