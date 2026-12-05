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
import { createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { UserStatus } from "@iam/contracts-core";

import type { AdminUserCommandDeps } from "../admin-commands";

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
  invalidateSubjectAccess: AdminUserCommandDeps["invalidateSubjectAccess"];
  sessionRevocation: AdminUserCommandDeps["sessionRevocation"];
}

export function bindResignationParticipants(
  tx: SourceTx,
  recordUserDocumentChanges: AdminSourceCommandDeps["recordUserDocumentChanges"],
) {
  return {
    ...bindEmploymentResignation(tx),
    userStore: createUserFacts(tx.db),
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

    return await mutation.locked(
      async (tx) => {
        const participants = bind(tx, deps.recordUserDocumentChanges);
        const current = await participants.userStore.lockUserByUsername(username, authorization?.kind === "scoped");
        return current === null ? null : { current, participants };
      },
      () => new UserNotFoundError("用户不存在"),
      async (tx, { current, participants }) => {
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
        const updatedUser = userChanged
          ? await participants.userStore.updateUserByUsername(username, { status: UserStatus.Disable })
          : current;
        if (updatedUser === null) throw new Error("Locked User resignation returned no row");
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
        tx.afterCommit.bestEffort("subject_access.invalidate", () =>
          deps.invalidateSubjectAccess(current.subjectIdentifier),
        );
        tx.afterCommit.bestEffort("admin.session_revoke.user", async () => {
          await deps.sessionRevocation.revokeUserSessions({
            userId: current.id,
            subjectIdentifier: current.subjectIdentifier,
            reason: "user_disabled",
            onlyBeforeAccessVersion: updatedUser.accessVersion,
            auditContext,
          });
        });
        return { changed, result: null };
      },
      adminAuditTransactionOptions(auditContext),
    );
  }

  return { execute };
}

export type ResignUser = ReturnType<typeof createResignUser>;
