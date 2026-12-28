import { expect, test } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type DocumentSyncCompositions, run } from "../document/document-sync";
import { createRecordingContext } from "./recording-context";

const maintenance = ["--writers-stopped", "--drained"];
const missingUser = [
  "document-count-mismatch",
  "document-subject-count-mismatch",
  "document-subject-not-unique",
  "document-missing",
];
const baseline = { userDocumentFailed: 2, organizationDocumentFailed: 3 };

function users(...codes: string[]) {
  return {
    version: 2,
    gate: "postgres" as const,
    verifiedAt: "2026-01-01",
    status: codes.length ? ("failed" as const) : ("passed" as const),
    counts: {
      users: 3,
      documents: codes.includes("document-missing") ? 2 : 3,
      verifiedUsers: 3,
      deletedUsers: 0,
      tombstones: 0,
      placeholders: 0,
    },
    failures: codes.map((code) => ({ code, count: 1, samples: ["user:12345"] })),
  };
}

function organizations(...codes: string[]) {
  return {
    version: 1 as const,
    schemaVersion: 2,
    verifiedAt: "2026-01-01",
    status: codes.length ? ("failed" as const) : ("passed" as const),
    counts: {
      organizations: 2,
      deletedOrganizations: 0,
      documents: 2,
      visibleDocuments: 2,
      tombstones: 0,
      placeholders: 0,
    },
    failures: codes.map((code) => ({ code, count: 1, organizationIds: [98765] })),
  };
}

function fixture(user = users(), organization = organizations()) {
  const context = createRecordingContext({
    IAM_OPS_DATABASE_URL: "postgresql://example.invalid/iam",
    IAM_OPS_USER_DOCUMENT_BACKFILL_BATCH_SIZE: "41",
    IAM_OPS_ORGANIZATION_DOCUMENT_BACKFILL_BATCH_SIZE: "42",
  });
  const opened: string[] = [];
  const closed: string[] = [];
  const writes: string[] = [];
  const reads: string[] = [];
  const open = (name: string) => {
    opened.push(name);
    return async (reason = "command-completed") => {
      closed.push(`${name}:${reason}`);
    };
  };
  const state = {
    published: false,
    finalUsers: users(),
    finalOrganizations: organizations(),
    blocked: false,
    wait: async (_signal?: AbortSignal) => {},
  };
  const compositions: DocumentSyncCompositions = {
    user: () => ({
      shutdown: open("user"),
      verify: async () => {
        reads.push("user");
        return state.published ? state.finalUsers : user;
      },
    }),
    organization: () => ({
      shutdown: open("organization"),
      verifier: {
        verify: async () => {
          reads.push("organization");
          return state.published ? state.finalOrganizations : organization;
        },
      },
    }),
    drain: () => ({
      close: open("drain"),
      baseline: async (options) => {
        if (options?.requireDrained && state.blocked) throw new Error("pending");
        return { ...baseline, userDocumentFailed: baseline.userDocumentFailed + writes.length };
      },
      waitUntilDrained: async (options) => {
        if (options?.baseline?.userDocumentFailed !== baseline.userDocumentFailed)
          throw new Error("Failure baseline was lost");
        await state.wait(options.signal);
        state.published = true;
        return { userDocumentFailed: 0, organizationDocumentFailed: 0 };
      },
    }),
    backfill: ({ kind }) => ({
      shutdown: open(`${kind}-backfill`),
      run: async (command) => {
        if (command.operation !== "backfill") throw new Error("Unexpected operation");
        writes.push(`${kind}:${command.batchSize}`);
        return { registered: 1, enqueued: 1 };
      },
    }),
  };
  return { context, opened, closed, writes, reads, state, run: (args: string[]) => run(args, compositions, context) };
}

test.each(
  [
    ["--writers-stopped"],
    ["--drained"],
    ["--force"],
    ["--deadline-ms", "300001"],
    ["--deadline-ms=1", "--deadline-ms=2"],
  ].map((args) => ({ args })),
)("rejects %j before opening resources", async ({ args }) => {
  const f = fixture();
  await f.run(args);
  expect(f.context.exitCode).toBe(2);
  expect(f.opened).toEqual([]);
});

test("read-only checks both kinds and reports counts and codes without samples", async () => {
  const f = fixture(users(...missingUser), organizations("source-mismatch"));
  await f.run([]);
  expect(f.context.exitCode).toBe(1);
  expect(f.opened).toEqual(["user", "organization"]);
  const log = f.context.stdoutLines.join("");
  expect(log).toContain("document-missing");
  expect(log).toContain("source-mismatch");
  expect(log).toContain('"documents":2');
  expect(log).not.toMatch(/samples|organizationIds|user:12345|example\.invalid/);
});

test("clean checks skip queue writes and publication waits in both modes", async () => {
  for (const args of [[], maintenance]) {
    const f = fixture();
    await f.run(args);
    expect(f.context.exitCode).toBeUndefined();
    expect(f.reads).toEqual(["user", "organization"]);
    expect(f.writes).toEqual([]);
    expect(f.state.published).toBeFalse();
  }
});

test.each([
  { user: users(...missingUser), organization: organizations(), writes: ["user:41"] },
  { user: users(), organization: organizations("missing-document"), writes: ["organization:42"] },
  {
    user: users("document-authoritative-mismatch"),
    organization: organizations("source-mismatch"),
    writes: ["user:41", "organization:42"],
  },
])("backfills only affected kinds once, waits and verifies both again %#", async ({ user, organization, writes }) => {
  const f = fixture(user, organization);
  await f.run(maintenance);
  expect(f.context.exitCode).toBeUndefined();
  expect(f.writes).toEqual([...writes]);
  expect(f.state.published).toBeTrue();
  expect(f.reads).toEqual(["user", "organization", "user", "organization"]);
  expect(f.closed).toHaveLength(f.opened.length);
});

test.each([
  { user: "document-source-invalid", organization: "source-mismatch" },
  { user: "document-subject-not-unique", organization: "missing-document" },
  { user: "document-authoritative-mismatch", organization: "invalid-source-path" },
  { user: "unknown", organization: "missing-document" },
  { user: "document-authoritative-mismatch", organization: "document-constraint-missing" },
  { user: "orphan-document", organization: "missing-document" },
  { user: "document-authoritative-mismatch", organization: "unpublished-version" },
])("blocks all writes if either report contains an unsafe failure %j", async ({ user, organization }) => {
  const f = fixture(users(user), organizations(organization));
  await f.run(maintenance);
  expect(f.context.exitCode).toBe(1);
  expect(f.writes).toEqual([]);
});

test("missing rows do not explain an additional duplicate subject", async () => {
  const report = users(...missingUser);
  for (const failure of report.failures) if (failure.code === "document-subject-not-unique") failure.count++;
  const f = fixture(report);
  await f.run(maintenance);
  expect(f.context.exitCode).toBe(1);
  expect(f.writes).toEqual([]);
});

test("active work or dead letters block maintenance before backfill", async () => {
  const f = fixture(users(...missingUser));
  f.state.blocked = true;
  await f.run(maintenance);
  expect(f.context.exitCode).toBe(1);
  expect(f.writes).toEqual([]);
  expect(f.closed).toEqual(["drain:command-failed"]);
});

test("a new difference on the other kind fails the final check without another backfill", async () => {
  const f = fixture(users(...missingUser));
  f.state.finalOrganizations = organizations("source-mismatch");
  await f.run(maintenance);
  expect(f.context.exitCode).toBe(1);
  expect(f.writes).toEqual(["user:41"]);
  expect(f.context.stdoutLines.join("")).toContain("source-mismatch");
});

test("worker failure stops before re-verification and suppresses database error details", async () => {
  const f = fixture(users(...missingUser));
  f.state.wait = async () => {
    throw new Error("private database details");
  };
  await f.run(maintenance);
  expect(f.context.exitCode).toBe(1);
  expect(f.writes).toEqual(["user:41"]);
  expect(f.reads).toEqual(["user", "organization"]);
  expect([...f.context.stdoutLines, ...f.context.stderrLines].join("")).not.toContain("private database details");
});

test("one deadline aborts the publication wait and closes all resources", async () => {
  const f = fixture(users(...missingUser));
  f.state.wait = (signal) => sleep(1_000, undefined, { signal });
  await f.run([...maintenance, "--deadline-ms", "20"]);
  expect(f.context.exitCode).toBe(1);
  expect(f.writes).toEqual(["user:41"]);
  expect(f.reads).toEqual(["user", "organization"]);
  expect(f.closed.sort()).toEqual([
    "drain:deadline",
    "organization:deadline",
    "user-backfill:deadline",
    "user:deadline",
  ]);
});
