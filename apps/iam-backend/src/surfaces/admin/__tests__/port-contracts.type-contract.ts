import type { LockedAssignmentEndStorePort } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle";
import type { OrganizationResponsibilityRepository } from "@backend/directory/organization-responsibility/admin-queries";
import type { UserFacts } from "@backend/directory/user/facts";
import type { createResignUser } from "@backend/identity/account-lifecycle/admin-commands";
import type { LoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import type { createAdminLifecycleRevocation } from "@backend/surfaces/admin/composition/session/session-lifecycle";
import type {
  AdminLoginRestrictionPort,
  AdminSessionUserControlPort,
  AdminSessionUserSummaryPort,
} from "@backend/surfaces/admin/services/session-management/session-management.port";

type AdminSessionRevocationPort = ReturnType<typeof createAdminLifecycleRevocation>;

type AssertAssignable<Port, _Provider extends Port> = true;

type RevokeUserInput = Parameters<AdminSessionUserControlPort["revokeUserSessions"]>[0];
// @ts-expect-error Admin user Session Revocation always requires server audit context.
const missingAuditContext: RevokeUserInput = {
  userId: 1,
  reason: "admin_revoke",
};
void missingAuditContext;

type _LockedAssignmentEndStorePort = AssertAssignable<
  LockedAssignmentEndStorePort,
  OrganizationResponsibilityRepository
>;

type _AdminLoginRestrictionPort = AssertAssignable<AdminLoginRestrictionPort, LoginRestriction>;
type _AdminSessionUserSummaryPort = AssertAssignable<AdminSessionUserSummaryPort, UserFacts>;
type _ResignUserSessionRevocationPort = AssertAssignable<
  Parameters<typeof createResignUser>[0]["sessionRevocation"],
  AdminSessionRevocationPort
>;
