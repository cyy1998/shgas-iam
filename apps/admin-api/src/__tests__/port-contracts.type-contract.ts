import type { createAdminLifecycleRevocation } from "@admin-api/composition/session/session-lifecycle";
import type { ClientAdmissionEvaluatorPort } from "@admin-api/services/client-admission/client-admission.port";
import type {
  CustomAttributeDefinitionReader,
  CustomAttributeValueWritePort,
} from "@admin-api/services/custom-attribute/custom-attribute.port";
import type { createCustomAttributeRepository } from "@admin-api/services/custom-attribute/custom-attribute.repository";
import type { AdminEmploymentEffectiveRoleResolverPort } from "@admin-api/services/employment/employment.port";
import type { EmploymentRepository } from "@admin-api/services/employment/employment.repository";
import type { OrganizationResponsibilityRepository } from "@admin-api/services/organization-responsibility/organization-responsibility.repository";
import type {
  AdminLoginRestrictionPort,
  AdminSessionUserControlPort,
  AdminSessionUserSummaryPort,
} from "@admin-api/services/session-management/session-management.port";
import type {
  AdminUserEffectiveRoleResolverPort,
  AdminUserEmploymentReaderPort,
} from "@admin-api/services/user/user.port";
import type { UserRepository } from "@admin-api/services/user/user.repository";
import type {
  ResignUserReaderPort,
  ResignUserSessionRevocationPort,
  ResignUserTransactionPorts,
} from "@admin-api/use-cases/employment/resign-user/resign-user.port";
import type { UpdateEmploymentTransactionPorts } from "@admin-api/use-cases/employment/update-employment/update-employment.use-case";
import type { CreateOrganizationResponsibilityAssignmentTransactionPorts } from "@admin-api/use-cases/organization-responsibility/create-assignment/create-assignment.use-case";
import type { ManageOrganizationResponsibilityAssignmentLifecycleTransactionPorts } from "@admin-api/use-cases/organization-responsibility/manage-assignment-lifecycle/manage-assignment-lifecycle.use-case";
import type { LockedEmploymentEndStorePort } from "@iam/assignment-resolution/employment-lifecycle";
import type { LockedAssignmentEndStorePort } from "@iam/assignment-resolution/organization-responsibility/assignment-lifecycle";
import type { RoleAssignmentResolver } from "@iam/assignment-resolution/role-assignment";
import type { createApplicationAdmissionEvaluator } from "@iam/documents/user/admission";
import type { LoginRestriction } from "@iam/login-restriction";

type AdminSessionRevocationPort = ReturnType<typeof createAdminLifecycleRevocation>;

type AssertAssignable<Port, _Provider extends Port> = true;

type RevokeUserInput = Parameters<AdminSessionUserControlPort["revokeUserSessions"]>[0];
// @ts-expect-error Admin user Session Revocation always requires server audit context.
const missingAuditContext: RevokeUserInput = {
  userId: 1,
  reason: "admin_revoke",
};
void missingAuditContext;

type _ClientAdmissionEvaluatorPort = AssertAssignable<
  ClientAdmissionEvaluatorPort,
  ReturnType<typeof createApplicationAdmissionEvaluator>
>;

type CustomAttributeRepository = ReturnType<typeof createCustomAttributeRepository>;
type _CustomAttributeDefinitionReader = AssertAssignable<CustomAttributeDefinitionReader, CustomAttributeRepository>;
type _CustomAttributeValueWritePort = AssertAssignable<CustomAttributeValueWritePort, CustomAttributeRepository>;

type _UpdateEmploymentStorePort = AssertAssignable<
  UpdateEmploymentTransactionPorts["employmentStore"],
  EmploymentRepository
>;
type _LockedEmploymentEndStorePort = AssertAssignable<LockedEmploymentEndStorePort, EmploymentRepository>;
type _LockedAssignmentEndStorePort = AssertAssignable<
  LockedAssignmentEndStorePort,
  OrganizationResponsibilityRepository
>;
type _AdminEmploymentEffectiveRoleResolverPort = AssertAssignable<
  AdminEmploymentEffectiveRoleResolverPort,
  RoleAssignmentResolver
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
type _AdminUserEmploymentReaderPort = AssertAssignable<AdminUserEmploymentReaderPort, EmploymentRepository>;
type _AdminUserEffectiveRoleResolverPort = AssertAssignable<AdminUserEffectiveRoleResolverPort, RoleAssignmentResolver>;

type _AdminLoginRestrictionPort = AssertAssignable<AdminLoginRestrictionPort, LoginRestriction>;
type _AdminSessionUserSummaryPort = AssertAssignable<AdminSessionUserSummaryPort, UserRepository>;
type _ResignUserSessionRevocationPort = AssertAssignable<ResignUserSessionRevocationPort, AdminSessionRevocationPort>;
