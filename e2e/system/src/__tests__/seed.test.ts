import { describe, expect, test } from "bun:test";
import { createE2ESeedSubjects, type E2EScenarioOwner, seedE2EScenario } from "../seed/seed.ts";

describe("E2E scenario seed", () => {
  test("keeps credentials out of references and preserves the seeded subject states", async () => {
    const established: Parameters<E2EScenarioOwner["establish"]>[0][] = [];
    const owner: E2EScenarioOwner = {
      async establish(input) {
        established.push(input);
        return {
          adminMixedRoleAssignmentId: 45,
          hiddenResponsibilityAssignmentId: 41,
          hrSecondScopeRoleAssignmentId: 42,
          outsideResponsibilityHolderEmploymentId: 43,
          responsibilityHolderEmploymentId: 44,
        };
      },
    };

    const result = await seedE2EScenario({
      adminPassword: "SYNTHETIC-PASSWORD-ONLY-FOR-E2E",
      canonicalOrigin: "http://127.0.0.1:43123",
      internalOrigin: "http://internal.iam.localhost:43123",
      owner,
      random: scenarioRandom(),
      runId: "20260806123000000-a1b2c3d4",
    });

    expect(established).toHaveLength(1);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toMatch(/password|token|secret|apiKey/iu);
    const { adminPassword, internalApiKey, gatewayApiKey } = established[0]!;
    for (const credential of [adminPassword, internalApiKey, gatewayApiKey]) {
      expect(serialized).not.toContain(credential);
    }
    expect(new Set(createE2ESeedSubjects(result))).toEqual(
      new Set([
        { subjectIdentifier: result.adminSubjectIdentifier, state: "enabled" },
        { subjectIdentifier: result.hrAdminSubjectIdentifier, state: "enabled" },
        { subjectIdentifier: result.delegateeSubjectIdentifier, state: "enabled" },
        { subjectIdentifier: result.pausedSubjectIdentifier, state: "disabled" },
        { subjectIdentifier: result.disabledSubjectIdentifier, state: "disabled" },
        { subjectIdentifier: result.noScopeHrAdminSubjectIdentifier, state: "enabled" },
        { subjectIdentifier: result.smsBindingSubjectIdentifier, state: "enabled" },
      ]),
    );
  });
});

function scenarioRandom() {
  let next = 0;
  return { uuid: () => `3b766c91-1daa-4c09-89e4-ea87ad12345${++next}` };
}
