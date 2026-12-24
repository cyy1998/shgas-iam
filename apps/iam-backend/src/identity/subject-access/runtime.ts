import { createSessionKernel, type SessionKernelOptions } from "@backend/identity/session-kernel";
import type { DbClient } from "@backend/platform/db";
import { users } from "@backend/platform/db/schema/public";
import { UserStatus } from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import { SubjectAccessUnavailableError } from "./errors";
import { createLoginCheck, type SubjectAccessReadPort } from "./login";

export function createSubjectAccessReader(db: Pick<DbClient, "select">): SubjectAccessReadPort {
  return {
    async read(subjectIdentifier) {
      try {
        const [row] = await db
          .select({
            userId: users.id,
            status: users.status,
            isDelete: users.isDelete,
            accessVersion: users.accessVersion,
          })
          .from(users)
          .where(eq(users.subjectIdentifier, subjectIdentifier));
        if (!row) return { kind: "absent" };
        return {
          kind: "present",
          userId: row.userId,
          enabled: !row.isDelete && row.status === UserStatus.Enable,
          accessVersion: row.accessVersion,
        };
      } catch (cause) {
        throw new SubjectAccessUnavailableError(cause);
      }
    },
  };
}

export function createSubjectAccessSessionStack(options: SessionKernelOptions) {
  return { kernel: createSessionKernel(options), checkLogin: createLoginCheck(createSubjectAccessReader(options.db)) };
}
