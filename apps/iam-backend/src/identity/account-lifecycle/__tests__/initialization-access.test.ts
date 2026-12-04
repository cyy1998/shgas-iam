import { expect, test } from "bun:test";
import { completeInitializationAccess } from "../initialization";

for (const missing of ["postgres", "facts", "access", null]) {
  test(`首次访问只在已发布事实后 seed，并保留已有 Barrier：${missing ?? "complete"}`, async () => {
    const calls: string[] = [];
    const subjectIdentifier = "initial-admin";
    const seededAt = new Date("2026-08-01T00:00:00Z");
    let failure: unknown;
    let result: unknown;
    try {
      result = await completeInitializationAccess({
        subjectIdentifier,
        nowDate: () => seededAt,
        async verifyPostgres() {
          calls.push("postgres");
          return { status: missing === "postgres" ? "failed" : "passed" };
        },
        async factsArePublished() {
          calls.push("facts");
          return missing !== "facts";
        },
        async seedMany(subjects, now) {
          calls.push("seed");
          expect(subjects).toEqual([{ subjectIdentifier, state: "enabled" }]);
          expect(now).toBe(seededAt);
          return { seeded: 0, retainedExisting: 1 };
        },
        async verifyAccess() {
          calls.push("access");
          return { status: missing === "access" ? "failed" : "passed" };
        },
      });
    } catch (error) {
      failure = error;
    }
    expect(calls).toEqual(
      missing === "postgres"
        ? ["postgres"]
        : missing === "facts"
          ? ["postgres", "facts"]
          : ["postgres", "facts", "seed", "access"],
    );
    if (missing) expect(failure).toBeInstanceOf(Error);
    else {
      expect(failure).toBeUndefined();
      expect(result).toEqual({ seeded: 0, retainedExisting: 1 });
    }
  });
}
