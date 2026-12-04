import { describe, expect, test } from "bun:test";
import { auditActionOptions, getAuditActionLabel } from "../actions";

describe("audit action catalog", () => {
  test("labels canonical actions and preserves unknown actions verbatim", () => {
    expect(getAuditActionLabel("auth.login.password")).toBe("密码登录");
    expect(getAuditActionLabel("auth.login.password.failure")).toBe("auth.login.password.failure");
    expect(getAuditActionLabel("external.import.success")).toBe("external.import.success");
    expect(getAuditActionLabel("constructor")).toBe("constructor");
  });

  test("offers a canonical action without inventing options for legacy result actions", () => {
    expect(auditActionOptions).toContainEqual({ value: "auth.login.password", label: "密码登录" });
    expect(auditActionOptions.map(({ value }) => value)).not.toContain("auth.login.password.failure");
  });
});
