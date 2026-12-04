import type { LockedAssignmentEndStorePort } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle";
import type { EmploymentRepository } from "@backend/directory/employment/admin-queries";
import type { OrganizationResponsibilityRepository } from "@backend/directory/organization-responsibility/admin-queries";
import type { LoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import type { createAdminLifecycleRevocation } from "@backend/surfaces/admin/composition/session/session-lifecycle";
import type {
  AdminLoginRestrictionPort,
  AdminSessionUserControlPort,
  AdminSessionUserSummaryPort,
} from "@backend/surfaces/admin/services/session-management/session-management.port";
import type { UserRepository } from "@backend/surfaces/admin/services/user/user.repository";
import type {
  ResignUserReaderPort,
  ResignUserSessionRevocationPort,
  ResignUserTransactionPorts,
} from "@backend/surfaces/admin/use-cases/employment/resign-user/resign-user.port";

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

type _ResignUserReaderPort = AssertAssignable<ResignUserReaderPort, UserRepository>;
type _ResignUserTransactionPortsEmploymentStore = AssertAssignable<
  ResignUserTransactionPorts["employmentStore"],
  EmploymentRepository
>;
type _ResignUserTransactionPortsuserStore = AssertAssignable<ResignUserTransactionPorts["userStore"], UserRepository>;

type _AdminLoginRestrictionPort = AssertAssignable<AdminLoginRestrictionPort, LoginRestriction>;
type _AdminSessionUserSummaryPort = AssertAssignable<AdminSessionUserSummaryPort, UserRepository>;
type _ResignUserSessionRevocationPort = AssertAssignable<ResignUserSessionRevocationPort, AdminSessionRevocationPort>;
