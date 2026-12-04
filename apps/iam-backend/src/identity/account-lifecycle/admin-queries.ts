import { UserNotFoundError } from "@backend/directory/domain/user";
import type { AdminUserQueries, UserDetailDto } from "@backend/directory/user/admin-queries";
import type { UserFacts } from "@backend/directory/user/facts";
import { requireSubjectAccessOperation, type SubjectAccessOperation } from "@backend/identity/subject-access";

export function createAdminAccountQueries(
  deps: Pick<UserFacts, "getUserBySubjectIdentifierForPermittedAdmin"> &
    Pick<AdminUserQueries, "getUserDetailForAdmin">,
) {
  async function getUserDetailForPermittedAdmin(
    operation: SubjectAccessOperation,
    subjectIdentifier: string,
  ): Promise<UserDetailDto> {
    requireSubjectAccessOperation(operation).requirePermission(subjectIdentifier);
    const user = await deps.getUserBySubjectIdentifierForPermittedAdmin(subjectIdentifier);
    if (user === null) throw new UserNotFoundError("用户不存在");
    const detail = await deps.getUserDetailForAdmin(user);
    requireSubjectAccessOperation(operation).requirePermission(subjectIdentifier);
    return detail;
  }

  return { getUserDetailForPermittedAdmin };
}

export type AdminAccountQueries = ReturnType<typeof createAdminAccountQueries>;
