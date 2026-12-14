import type { AdminModuleCode } from "@iam/contracts-directory";

// 阅读帮助只沿用登录要求，不绑定任何管理模块 capability。
export const HR_MANUAL_PATH = "/help/hr-admin";

export const ADMIN_MODULE_ACCESS_KEYS = {
  user: "canAccessUser",
  organization: "canAccessOrganization",
  organizationResponsibility: "canAccessOrganizationResponsibility",
  position: "canAccessPosition",
  employment: "canAccessEmployment",
  client: "canAccessClient",
  role: "canAccessRole",
  delegation: "canAccessDelegation",
  sessionManagement: "canAccessSessionManagement",
  audit: "canAccessAudit",
  systemConfig: "canAccessSystemConfig",
} as const satisfies Record<AdminModuleCode, string>;

export const ADMIN_MANAGEMENT_ROUTE_REGISTRY = {
  "/users": "user",
  "/organizations": "organization",
  "/organization-responsibilities": "organizationResponsibility",
  "/organization-responsibilities/assignments": "organizationResponsibility",
  "/organization-responsibilities/types": "organizationResponsibility",
  "/positions": "position",
  "/employments": "employment",
  "/clients": "client",
  "/clients/:clientCode/edit": "client",
  "/clients/:clientCode/sso": "client",
  "/roles": "role",
  "/delegations": "delegation",
  "/sessions": "sessionManagement",
  "/audit-logs": "audit",
  "/system-config": "systemConfig",
} as const satisfies Record<string, AdminModuleCode>;

export type AdminManagementPath = keyof typeof ADMIN_MANAGEMENT_ROUTE_REGISTRY;

export const adminManagementPaths = Object.keys(ADMIN_MANAGEMENT_ROUTE_REGISTRY) as AdminManagementPath[];

export function getAdminRouteAccess(path: AdminManagementPath) {
  return ADMIN_MODULE_ACCESS_KEYS[ADMIN_MANAGEMENT_ROUTE_REGISTRY[path]];
}
