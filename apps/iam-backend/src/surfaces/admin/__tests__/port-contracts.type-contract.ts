import type { LockedEmploymentEndStorePort } from "@backend/directory/assignment-resolution/employment-lifecycle";
import type { LockedAssignmentEndStorePort } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle";
import type { LoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import type { createAdminLifecycleRevocation } from "@backend/surfaces/admin/composition/session/session-lifecycle";
import type { EmploymentRepository } from "@backend/surfaces/admin/services/employment/employment.repository";
import type { OrganizationResponsibilityRepository } from "@backend/surfaces/admin/services/organization-responsibility/organization-responsibility.repository";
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
import type { UpdateEmploymentTransactionPorts } from "@backend/surfaces/admin/use-cases/employment/update-employment/update-employment.use-case";
import type { CreateOrganizationResponsibilityAssignmentTransactionPorts } from "@backend/surfaces/admin/use-cases/organization-responsibility/create-assignment/create-assignment.use-case";
import type { ManageOrganizationResponsibilityAssignmentLifecycleTransactionPorts } from "@backend/surfaces/admin/use-cases/organization-responsibility/manage-assignment-lifecycle/manage-assignment-lifecycle.use-case";

type AdminSessionRevocationPort = ReturnType<typeof createAdminLifecycleRevocation>;

type AssertAssignable<Port, _Provider extends Port> = true;

type RevokeUserInput = Parameters<AdminSessionUserControlPort["revokeUserSessions"]>[0];
// @ts-expect-error Admin user Session Revocation always requires server audit context.
const missingAuditContext: RevokeUserInput = {
  userId: 1,
  reason: "admin_revoke",
};
void missingAuditContext;

type _UpdateEmploymentStorePort = AssertAssignable<
  UpdateEmploymentTransactionPorts["employmentStore"],
  EmploymentRepository
>;
type _LockedEmploymentEndStorePort = AssertAssignable<LockedEmploymentEndStorePort, EmploymentRepository>;
type _LockedAssignmentEndStorePort = AssertAssignable<
  LockedAssignmentEndStorePort,
  OrganizationResponsibilityRepository
>;

type _CreateOrganizationResponsibilityAssignmentTransactionPortsassignmentStore = AssertAssignable<
  CreateOrganizationResponsibilityAssignmentTransactionPorts["assignmentStore"],
  OrganizationResponsibilityRepository
>;
type _CreateOrganizationResponsibilityAssignmentTransactionPortsemploymentReader = AssertAssignable<
  CreateOrganizationResponsibilityAssignmentTransactionPorts["employmentReader"],
  OrganizationResponsibilityRepository
>;
type _CreateOrganizationResponsibilityAssignmentTransactionPortsorganizationReader = AssertAssignable<
  CreateOrganizationResponsibilityAssignmentTransactionPorts["organizationReader"],
  OrganizationResponsibilityRepository
>;
type _ManageOrganizationResponsibilityAssignmentLifecycleTransactionPortsassignmentStore = AssertAssignable<
  ManageOrganizationResponsibilityAssignmentLifecycleTransactionPorts["assignmentStore"],
  OrganizationResponsibilityRepository
>;

type _ResignUserReaderPort = AssertAssignable<ResignUserReaderPort, UserRepository>;
type _ResignUserTransactionPortsuserStore = AssertAssignable<ResignUserTransactionPorts["userStore"], UserRepository>;

type _AdminLoginRestrictionPort = AssertAssignable<AdminLoginRestrictionPort, LoginRestriction>;
type _AdminSessionUserSummaryPort = AssertAssignable<AdminSessionUserSummaryPort, UserRepository>;
type _ResignUserSessionRevocationPort = AssertAssignable<ResignUserSessionRevocationPort, AdminSessionRevocationPort>;
