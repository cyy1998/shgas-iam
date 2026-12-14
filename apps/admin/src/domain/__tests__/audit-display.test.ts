import { describe, expect, it } from "vitest";
import { buildConditions, getActionLabel, getActorDisplay, getTargetDisplay } from "../audit-display";

describe("AuditLogTable buildConditions", () => {
  it("preserves unknown actions in labels and search conditions", () => {
    expect(getActionLabel("auth.login.password.failure")).toBe("auth.login.password.failure");
    expect(getActionLabel("external.import.success")).toBe("external.import.success");
    expect(buildConditions({ actions: ["external.import.success"], outcome: "failure" }, {})).toMatchObject({
      actions: ["external.import.success"],
      outcome: "failure",
    });
  });

  it("maps trimmed request and trace ids into audit log search conditions", () => {
    expect(
      buildConditions(
        {
          requestId: " req-1 ",
          traceId: " 11111111111111111111111111111111 ",
        },
        {},
      ),
    ).toMatchObject({
      requestId: "req-1",
      traceId: "11111111111111111111111111111111",
    });
  });
});

it("uses stable identifiers and trimmed display names for actors and targets", () => {
  const row = {
    actorType: "admin" as const,
    actorUsername: null,
    actorUserId: 9,
    actorClientCode: null,
    actorSystemKey: null,
    targetType: "organization",
    targetCode: "FIN",
    targetId: 2,
    details: { actorName: " 王 ", orgName: " 财务 " },
  };
  expect(getActorDisplay(row)).toEqual({ code: "#9", name: "王", typeLabel: "管理员" });
  expect(getTargetDisplay(row)).toEqual({ code: "FIN", name: "财务", typeLabel: "组织" });
});

it("gives the fixed scope priority over a conflicting search filter", () => {
  expect(buildConditions({ targetType: "role", actorKeyword: " " }, { targetType: "user", targetId: 7 })).toStrictEqual(
    {
      targetType: "user",
      targetId: 7,
    },
  );
});
