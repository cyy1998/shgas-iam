import { describe, expect, test } from "bun:test";
import {
  ADMIN_AUTHORIZATION_REASON_CODES,
  ADMIN_MODULE_CODES,
  AdminCapabilitySummarySchema,
  AdminModuleCodeSchema,
  AdminOrganizationAllowedActionsSchema,
  AdminOrganizationResponsibilityAllowedActionsSchema,
  AdminUserAllowedActionsSchema,
} from "../admin-authorization";

describe("Admin authorization contract", () => {
  test("rejects the retired systemLog module code", () => {
    expect(AdminModuleCodeSchema.safeParse("systemLog").success).toBe(false);
  });

  test("accepts a complete capability summary with current modules and rejects retired modules", () => {
    const result = AdminCapabilitySummarySchema.parse({
      visibleModules: [...ADMIN_MODULE_CODES],
      collectionActions: {
        delegation: { create: { allowed: true, reason: null } },
        user: { create: { allowed: true, reason: null } },
        employment: { create: { allowed: true, reason: null } },
        organization: { createRoot: { allowed: false, reason: "ACTION_NOT_GRANTED" } },
        organizationResponsibility: {
          manageTypes: { allowed: false, reason: "ACTION_NOT_GRANTED" },
          create: { allowed: true, reason: null },
        },
        position: {
          create: { allowed: true, reason: null },
          edit: { allowed: true, reason: null },
          changeStatus: { allowed: true, reason: null },
          delete: { allowed: true, reason: null },
        },
      },
    });

    expect(result.visibleModules).toEqual([...ADMIN_MODULE_CODES]);
    expect(
      AdminCapabilitySummarySchema.safeParse({
        ...result,
        visibleModules: [...result.visibleModules, "systemLog"],
      }).success,
    ).toBe(false);
    expect(ADMIN_AUTHORIZATION_REASON_CODES).toEqual([
      "ACTION_NOT_GRANTED",
      "RESOURCE_OUT_OF_SCOPE",
      "USER_NOT_HR_MANAGED",
      "USER_HAS_OUT_OF_SCOPE_OPEN_EMPLOYMENT",
      "USER_NOT_ENABLED",
      "USER_DISABLED",
      "RESOURCE_STATE_NOT_ACTIONABLE",
      "INTEGRITY_GUARD_BLOCKED",
      "UNMANAGEABLE_RESPONSIBILITY_BLOCKED",
    ]);
  });

  test("rejects omitted decisions and inconsistent allowed/reason pairs", () => {
    expect(() =>
      AdminCapabilitySummarySchema.parse({
        visibleModules: ["user"],
        collectionActions: {
          user: { create: { allowed: true, reason: "ACTION_NOT_GRANTED" } },
        },
      }),
    ).toThrow();

    expect(() =>
      AdminCapabilitySummarySchema.parse({
        visibleModules: ["future-module"],
        collectionActions: {},
      }),
    ).toThrow();
  });

  test("requires every canonical User detail action decision", () => {
    const denied = { allowed: false, reason: "ACTION_NOT_GRANTED" } as const;

    expect(
      AdminUserAllowedActionsSchema.parse({
        editProfile: denied,
        unlinkWecom: denied,
        resetPassword: denied,
        changeStatus: denied,
        delete: denied,
        resign: denied,
      }),
    ).toEqual({
      editProfile: denied,
      unlinkWecom: denied,
      resetPassword: denied,
      changeStatus: denied,
      delete: denied,
      resign: denied,
    });
    expect(() =>
      AdminUserAllowedActionsSchema.parse({
        editProfile: denied,
      }),
    ).toThrow();
  });

  test("requires every canonical Organization detail action decision", () => {
    const allowed = { allowed: true, reason: null } as const;
    const denied = { allowed: false, reason: "INTEGRITY_GUARD_BLOCKED" } as const;

    expect(
      AdminOrganizationAllowedActionsSchema.parse({
        previewDelete: allowed,
        createChild: allowed,
        edit: allowed,
        changeStatus: denied,
        delete: denied,
      }),
    ).toEqual({
      previewDelete: allowed,
      createChild: allowed,
      edit: allowed,
      changeStatus: denied,
      delete: denied,
    });
    expect(() =>
      AdminOrganizationAllowedActionsSchema.parse({
        previewDelete: allowed,
        createChild: allowed,
        edit: allowed,
        changeStatus: denied,
      }),
    ).toThrow();
  });

  test("requires every canonical Organization Responsibility row decision", () => {
    const allowed = { allowed: true, reason: null } as const;
    const denied = {
      allowed: false,
      reason: "RESOURCE_STATE_NOT_ACTIONABLE",
    } as const;

    expect(
      AdminOrganizationResponsibilityAllowedActionsSchema.parse({
        pause: allowed,
        resume: denied,
        end: allowed,
      }),
    ).toEqual({
      pause: allowed,
      resume: denied,
      end: allowed,
    });
    expect(() =>
      AdminOrganizationResponsibilityAllowedActionsSchema.parse({
        pause: allowed,
        end: allowed,
      }),
    ).toThrow();
  });
});
