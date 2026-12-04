import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import type { AdminUserAuthorization } from "@backend/directory/authorization/admin";
import { UserNotFoundError } from "@backend/directory/domain/user";
import {
  assertResignationAllowed,
  bindEmploymentResignation,
  buildEmploymentResignUserAudit,
  endEmploymentsForResignation,
} from "@backend/directory/employment/resignation";
import { createUserFacts, type UserFacts } from "@backend/directory/user/facts";
import type { SubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import { createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { UserStatus } from "@iam/contracts-core";
import { bindTransitionMutation } from "./admin-user-participants";
import { runAdminSubjectAccessMutation } from "./subject-access-mutation";

interface ResignUserOptions {
  auditContext?: AdminAuditContext;
  authorization?: AdminUserAuthorization;
}

interface ResignUserDeps extends AdminSourceCommandDeps {
  userReader: Pick<
    UserFacts,
    | "getAnyUserByUsername"
    | "getUserByUsernameForAdmin"
    | "getOpenEmploymentOrganizationIdsByUserId"
    | "getEndedEmploymentOrganizationIdsByUserId"
  >;
  subjectAccessLifecycle: Pick<SubjectAccessLifecycle, "run">;
  sessionRevocation: {
    prepareUserSessionRevocation: (input: {
      userId: number;
      subjectIdentifier: string;
      reason: "user_disabled";
      auditContext?: AdminAuditContext;
    }) => Promise<{
      revoke: (input: { onlySubjectAccessTransitionId?: string }) => Promise<unknown>;
    }>;
  };
}

export function bindResignationParticipants(
  tx: SourceTx,
  recordUserDocumentChanges: AdminSourceCommandDeps["recordUserDocumentChanges"],
) {
  return {
    ...bindEmploymentResignation(tx),
    userStore: createUserFacts(tx.db),
    subjectAccessMutation: bindTransitionMutation(tx),
    auditService: createAdminAuditWriter(createAuditRepository(tx.db)),
    userDocumentInvalidation: {
      recordChanges: (changes: Parameters<typeof recordUserDocumentChanges>[1]) =>
        recordUserDocumentChanges(tx, changes),
    },
  };
}

export function createResignUser(deps: ResignUserDeps, bind = bindResignationParticipants) {
  const mutation = createAdminMutation(deps.uow);

  async function execute({ username }: { username: string }, options: ResignUserOptions = {}) {
    const { auditContext, authorization } = options;
    const user =
      authorization?.kind === "scoped"
        ? await deps.userReader.getAnyUserByUsername(username)
        : await deps.userReader.getUserByUsernameForAdmin(username);
    if (user === null) throw new UserNotFoundError("用户不存在");
    await assertResignationAllowed(deps.userReader, user, authorization);

    let revocationPlan: Awaited<ReturnType<ResignUserDeps["sessionRevocation"]["prepareUserSessionRevocation"]>>;
    return await runAdminSubjectAccessMutation(deps.subjectAccessLifecycle, {
      subjectIdentifier: user.subjectIdentifier,
      disposition: "disabled",
      mutate: async (receipt) => {
        revocationPlan = await deps.sessionRevocation.prepareUserSessionRevocation({
          userId: user.id,
          subjectIdentifier: user.subjectIdentifier,
          reason: "user_disabled",
          auditContext,
        });
        return await mutation.locked(
          async (tx) => {
            const participants = bind(tx, deps.recordUserDocumentChanges);
            const current = await participants.userStore.lockUserByUsername(username, authorization?.kind === "scoped");
            return current === null ? null : { current, participants };
          },
          () => new UserNotFoundError("用户不存在"),
          async (tx, { current, participants }) =>
            await participants.subjectAccessMutation.runMutation(
              receipt,
              async () => {
                const { documentChanges, endedEmployments, transactionTime } = await endEmploymentsForResignation(
                  tx,
                  {
                    user: current,
                    authorization,
                    auditContext,
                    clock: deps.clock,
                  },
                  participants,
                );
                const userChanged = current.status !== UserStatus.Disable;
                if (userChanged) {
                  const updatedUser = await participants.userStore.updateUserByUsername(username, {
                    status: UserStatus.Disable,
                  });
                  if (updatedUser === null) throw new Error("Locked User resignation returned no row");
                }
                const changed = userChanged || documentChanges.length > 0;
                await participants.auditService.recordAuditLog(
                  buildEmploymentResignUserAudit(
                    current,
                    auditContext,
                    changed,
                    endedEmployments,
                    changed ? transactionTime : undefined,
                  ),
                );
                if (changed) {
                  await participants.userDocumentInvalidation.recordChanges([
                    ...(userChanged ? [{ kind: "user" as const, userId: current.id }] : []),
                    ...documentChanges,
                  ]);
                }
                return { changed, result: null };
              },
              () => "disabled",
            ),
          adminAuditTransactionOptions(auditContext),
        );
      },
      revokeSessions: async (_result, context) => {
        await revocationPlan.revoke({
          onlySubjectAccessTransitionId: context.invalidatedSubjectAccessTransitionId,
        });
      },
      observability: {
        requestId: auditContext?.requestId ?? undefined,
        traceId: auditContext?.traceId ?? undefined,
      },
    });
  }

  return { execute };
}

export type ResignUser = ReturnType<typeof createResignUser>;
