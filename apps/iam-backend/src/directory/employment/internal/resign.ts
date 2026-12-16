import { adminAuditTransactionOptions, createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import type { AdminUserAuthorization } from "@backend/directory/authorization/admin";
import { UserNotFoundError } from "@backend/directory/domain/user";
import type { UserFacts } from "@backend/directory/user/facts";
import type { SourceTx } from "@backend/platform/db";
import type { AdminAuditContext } from "@backend/platform/runtime/audit";
import { UserStatus } from "@iam/contracts-core";
import { bindEmploymentParticipants } from "./participants";
import { assertResignationAllowed, buildEmploymentResignUserAudit, endEmploymentsForResignation } from "./resignation";

interface ResignUserOptions {
  auditContext?: AdminAuditContext;
  authorization?: AdminUserAuthorization;
}

interface ResignUserDeps extends AdminSourceCommandDeps {
  revokeAllUserSessions: (tx: SourceTx["db"], userId: number, reason: "user_disabled") => Promise<unknown>;
  userReader: Pick<
    UserFacts,
    "getAnyUserByUsername" | "getUserByUsernameForAdmin" | "getResignationEmploymentOrganizations"
  >;
}

export function createResignUser(deps: ResignUserDeps, bind = bindEmploymentParticipants) {
  const mutation = createAdminMutation(deps.uow);

  async function execute({ username }: { username: string }, options: ResignUserOptions = {}) {
    const { auditContext, authorization } = options;
    const user =
      authorization?.kind === "scoped"
        ? await deps.userReader.getAnyUserByUsername(username)
        : await deps.userReader.getUserByUsernameForAdmin(username);
    if (user === null) throw new UserNotFoundError("用户不存在");
    await assertResignationAllowed(deps.userReader, user, authorization);

    return await mutation.locked(
      async (tx) => {
        const participants = bind(tx);
        const current = await participants.userStore.lockUserByUsername(username, authorization?.kind === "scoped");
        return current === null ? null : { current, participants };
      },
      () => new UserNotFoundError("用户不存在"),
      async (tx, { current, participants }) => {
        const { documentChanges, endedEmployments, transactionTime } = await endEmploymentsForResignation(
          {
            user: current,
            authorization,
            auditContext,
            clock: deps.clock,
          },
          participants,
        );
        const userChanged = current.status !== UserStatus.Disable;
        const updatedUser = userChanged
          ? await participants.userStore.updateUserByUsername(username, { status: UserStatus.Disable })
          : current;
        if (updatedUser === null) throw new Error("Locked User resignation returned no row");
        if (userChanged) await deps.revokeAllUserSessions(tx.db, current.id, "user_disabled");
        const changed = userChanged || documentChanges.length > 0;
        await participants.auditLogWriter.recordAuditLog(
          buildEmploymentResignUserAudit(
            current,
            auditContext,
            changed,
            endedEmployments,
            changed ? transactionTime : undefined,
          ),
        );
        if (changed) {
          await deps.recordUserDocumentChanges(tx, [
            ...(userChanged ? [{ kind: "user" as const, userId: current.id }] : []),
            ...documentChanges,
          ]);
        }
        return { changed, result: null };
      },
      adminAuditTransactionOptions(auditContext),
    );
  }

  return { execute };
}

export type ResignUser = ReturnType<typeof createResignUser>;
