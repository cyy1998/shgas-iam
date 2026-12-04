import { expect, mock, test } from "bun:test";
import type { CapturedSession } from "@backend/identity/session-kernel";
import type { SubjectAccessRevocationSummary } from "@backend/identity/subject-access";
import { AdminLoginStateUnavailableError } from "@backend/surfaces/admin/services/session-management/session-management.error";
import { captureRejection } from "@iam/test-support/assertions";
import { createAdminLifecycleRevocation } from "../session-lifecycle";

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
  const revoke = mock(async () => empty);
  const prepareUserSessionRevocation = mock(async () => ({ revoke }));
  const logError = mock(() => {});
  const lifecycle = createAdminLifecycleRevocation(
    {
      revokeUserSessions,
      executeCapturedSessions,
      prepareUserSessionRevocation,
      revokeClientSessions: async () => empty,
      revokePrincipalSession: async () => empty,
      revokeForPasswordReset: async () => ({ status: "completed", batch: empty }),
    },
    { error: logError },
  );
  return { lifecycle, revokeUserSessions, executeCapturedSessions, prepareUserSessionRevocation, revoke, logError };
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

test("a successful preparation keeps the captured plan and passes along the callback generation", async () => {
  const { lifecycle, revoke, revokeUserSessions } = fixture();
  const plan = await lifecycle.prepareUserSessionRevocation(input);
  await plan.revoke({ onlySubjectAccessTransitionId: "committed" });
  expect(revoke).toHaveBeenCalledWith(input.reason, { onlySubjectAccessTransitionId: "committed" });
  expect(revokeUserSessions).not.toHaveBeenCalled();
});

test("a failed preparation can revoke only a known committed generation", async () => {
  const { lifecycle, prepareUserSessionRevocation, revokeUserSessions, executeCapturedSessions } = fixture();
  prepareUserSessionRevocation.mockRejectedValueOnce(new Error("capture unavailable"));
  const plan = await lifecycle.prepareUserSessionRevocation(input);
  await plan.revoke({});
  expect(executeCapturedSessions).toHaveBeenCalledWith([]);
  expect(revokeUserSessions).not.toHaveBeenCalled();

  await plan.revoke({ onlySubjectAccessTransitionId: "committed" });
  expect(revokeUserSessions).toHaveBeenCalledWith({ subjectId: input.subjectIdentifier }, input.reason, {
    onlySubjectAccessTransitionId: "committed",
  });
});
