import { parseArgs } from "node:util";
import type {
  OrganizationDocumentVerificationReport,
  OrganizationDocumentVerifier,
} from "@backend/documents/core/organization/maintenance";
import type { createCurrentUserDocumentPostgresReadiness } from "@backend/documents/core/user/maintenance";
import type { createDocumentCommandComposition } from "@backend/documents/jobs/documents/command";
import {
  type createDocumentBackfillDrainProbe,
  DocumentSyncBlockedError,
} from "@backend/documents/jobs/documents/drain";
import { closeMaintenanceResources, runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";
import { type CommandContext, createCommandLogger } from "../../command-context";
import { parseOrganizationDocumentBackfillCommandEnv, parseUserDocumentPostgresReadinessCommandEnv } from "../../env";
import { hasRepeatedLongOptions } from "../arguments";
import { reportCommandFailure } from "../command-failure";
import { parseCommandDeadline } from "../deadline-option";

type UserVerifier = ReturnType<typeof createCurrentUserDocumentPostgresReadiness>;
type UserReport = Awaited<ReturnType<UserVerifier["verify"]>>;
type Shutdown = (reason: string) => Promise<void>;
interface VerifyOptions {
  databaseUrl: string;
  deadlineMs: number;
  logger: ReturnType<typeof createCommandLogger>;
}

export interface DocumentSyncCompositions {
  user: (options: VerifyOptions & { buildBatchSize: number }) => UserVerifier & { shutdown: Shutdown };
  organization: (options: VerifyOptions) => { verifier: OrganizationDocumentVerifier; shutdown: Shutdown };
  drain: typeof createDocumentBackfillDrainProbe;
  backfill: typeof createDocumentCommandComposition;
}

function canBackfill(users: UserReport, organizations: OrganizationDocumentVerificationReport) {
  if ([users, organizations].some((report) => report.status === "failed" && !report.failures.length)) return false;
  if (organizations.failures.some(({ code }) => code !== "missing-document" && code !== "source-mismatch"))
    return false;
  const { counts, failures } = users;
  const missing = failures.find(({ code }) => code === "document-missing")?.count ?? 0;
  return failures.every(({ code, count }) => {
    if (code === "document-authoritative-mismatch") return true;
    return (
      missing > 0 &&
      missing === counts.users - counts.documents &&
      count === missing &&
      [
        "document-missing",
        "document-count-mismatch",
        "document-subject-count-mismatch",
        "document-subject-not-unique",
      ].includes(code)
    );
  });
}

function summary({ status, counts, failures }: UserReport | OrganizationDocumentVerificationReport) {
  return { status, counts, failures: failures.map(({ code, count }) => ({ code, count })) };
}

async function sync(args: string[], compositions: DocumentSyncCompositions, context: CommandContext) {
  const { values } = parseArgs({
    args,
    options: {
      "writers-stopped": { type: "boolean" },
      drained: { type: "boolean" },
      "deadline-ms": { type: "string" },
    },
  });
  if (hasRepeatedLongOptions(args) || values["writers-stopped"] !== values.drained) {
    context.stderr.write("Use each option once. Maintenance requires --writers-stopped and --drained together.\n");
    context.exitCode = 2;
    return;
  }
  const deadlineMs = parseCommandDeadline(values["deadline-ms"], 300_000);
  const env = parseUserDocumentPostgresReadinessCommandEnv(context.env, context.stderr);
  const logger = createCommandLogger(context, env);
  const options = { databaseUrl: env.databaseUrl, deadlineMs, logger };
  const shutdowns: Shutdown[] = [];
  const passed = await runMaintenanceCommandWithLifecycle({
    signals: context,
    deadlineMs,
    shutdown: (reason) =>
      closeMaintenanceResources(shutdowns.map((shutdown) => Promise.resolve().then(() => shutdown(reason)))),
    async run(signal) {
      const drain = values.drained ? compositions.drain(options) : undefined;
      if (drain) shutdowns.push(drain.close);
      const baseline = await drain?.baseline({ requireDrained: true });
      signal.throwIfAborted();
      const user = compositions.user({ ...options, buildBatchSize: env.userDocument.rebuildBatchSize });
      shutdowns.push(user.shutdown);
      const organization = compositions.organization(options);
      shutdowns.push(organization.shutdown);
      const batchSize = env.userDocument.backfillBatchSize;

      async function verify(phase: "initial" | "final") {
        const [users, organizations] = await Promise.all([
          user.verify({ batchSize, signal }),
          organization.verifier.verify({ signal }),
        ]);
        signal.throwIfAborted();
        logger.info(
          { phase, user: summary(users), organization: summary(organizations) },
          "Document sync verification",
        );
        return { users, organizations, passed: users.status === "passed" && organizations.status === "passed" };
      }

      const { users, organizations, passed } = await verify("initial");
      if (passed || !drain) return passed;
      if (!canBackfill(users, organizations)) return false;

      const batches: Array<{ kind: "user" | "organization"; batchSize: number }> = [];
      if (users.status === "failed") batches.push({ kind: "user", batchSize });
      if (organizations.status === "failed") {
        const { organizationDocument } = parseOrganizationDocumentBackfillCommandEnv(context.env, context.stderr);
        batches.push({ kind: "organization", batchSize: organizationDocument.backfillBatchSize });
      }
      for (const { kind, batchSize } of batches) {
        signal.throwIfAborted();
        const command = compositions.backfill({ kind, env, logger, deadlineMs });
        shutdowns.push(command.shutdown);
        const { enqueued } = await command.run({ operation: "backfill", batchSize }, signal);
        logger.info({ kind, enqueued }, "Document sync backfill enqueued");
      }
      await drain.waitUntilDrained({ signal, baseline });
      signal.throwIfAborted();
      return (await verify("final")).passed;
    },
  });
  if (!passed) context.exitCode = 1;
}

export async function run(args: string[], compositions: DocumentSyncCompositions, context: CommandContext = process) {
  try {
    await sync(args, compositions, context);
  } catch (error) {
    reportCommandFailure(
      context,
      error,
      error instanceof DocumentSyncBlockedError
        ? error.message
        : "Document sync failed. Check pending work, dead letters and worker status.",
    );
  }
}
