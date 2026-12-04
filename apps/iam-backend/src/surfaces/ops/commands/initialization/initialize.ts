import { parseArgs } from "node:util";
import {
  createOrganizationDocumentCommandComposition,
  createUserDocumentCommandComposition,
} from "@backend/documents/jobs/documents/command";
import { createMaintenancePostgresResources } from "@backend/platform/db/maintenance";
import { LoggerSourceApp } from "@backend/platform/runtime/logger";
import {
  closeMaintenanceResources,
  createOfflineMaintenanceRedis,
  runMaintenanceCommandWithLifecycle,
} from "@backend/platform/runtime/maintenance";
import { type CommandContext, createCommandLogger } from "@backend/surfaces/ops/command-context";
import { completePublishedInitializationAccess } from "@backend/surfaces/ops/composition/initialization-access";
import {
  parseOfflineMaintenanceEnv,
  parseOrganizationDocumentBackfillCommandEnv,
  parseUserDocumentCommandEnv,
  parseUserDocumentPostgresReadinessCommandEnv,
} from "@backend/surfaces/ops/env";
import { parseCommandDeadline } from "../deadline-option";
import { InitializationInputSchema, resolveInitializationSecrets } from "./initialization-input";
import { initializeSourceFacts, verifyInitializationSource } from "./initialization-source";

async function main(args: string[], context: CommandContext) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { input: { type: "string" }, "deadline-ms": { type: "string" } },
  });
  const [operation] = positionals;
  if (positionals.length !== 1 || (operation !== "source" && operation !== "access") || !values.input)
    throw new Error("initialization-invalid-arguments");
  const input = InitializationInputSchema.parse(await Bun.file(values.input).json());
  const secrets = resolveInitializationSecrets(context.env);
  const deadlineMs = parseCommandDeadline(values["deadline-ms"]);
  const env = parseUserDocumentPostgresReadinessCommandEnv(context.env, context.stderr);
  const logger = createCommandLogger(context, {
    nodeEnv: env.nodeEnv,
    logLevel: env.log.level,
    logFormat: env.log.format,
    sourceApp: LoggerSourceApp.Ops,
  });
  const shutdowns: Array<(reason: string) => void | Promise<void>> = [];
  const result = await runMaintenanceCommandWithLifecycle({
    signals: context,
    deadlineMs,
    shutdown: (reason) =>
      closeMaintenanceResources(shutdowns.map((shutdown) => Promise.resolve().then(() => shutdown(reason)))),
    async run(signal) {
      const postgres = createMaintenancePostgresResources({ databaseUrl: env.databaseUrl, deadlineMs, scope: "user" });
      shutdowns.push(postgres.close);
      if (operation === "source") {
        const userEnv = parseUserDocumentCommandEnv(context.env, context.stderr);
        const organizationEnv = parseOrganizationDocumentBackfillCommandEnv(context.env, context.stderr);
        const user = createUserDocumentCommandComposition({
          env: userEnv,
          logger,
          deadlineMs,
          signal,
          limit: userEnv.userDocument.backfillBatchSize,
        });
        shutdowns.push(user.shutdown);
        const organization = createOrganizationDocumentCommandComposition({
          env: organizationEnv,
          logger,
          deadlineMs,
        });
        shutdowns.push(organization.shutdown);
        const source = await initializeSourceFacts(postgres.db, input, secrets);
        signal.throwIfAborted();
        if (!user.maintenance) throw new Error("initialization-backfill-unavailable");
        const userDocument = await user.maintenance.backfillAllUsers({
          batchSize: userEnv.userDocument.backfillBatchSize,
          signal,
        });
        const organizationDocument = await organization.processor.backfillAllOrganizations({
          batchSize: organizationEnv.organizationDocument.backfillBatchSize,
          signal,
        });
        return { ...source, userDocument, organizationDocument, publication: "not-verified" };
      }

      const redis = createOfflineMaintenanceRedis(parseOfflineMaintenanceEnv(context.env, context.stderr), signal);
      shutdowns.push(() => redis.close());
      const source = await verifyInitializationSource(postgres.db, input, secrets);
      await redis.connect();
      const access = await completePublishedInitializationAccess({
        db: postgres.db,
        runtime: { redis: redis.redis, clock: { nowDate: () => new Date(), now: Date.now } },
        source,
        username: input.admin.username,
        config: { buildBatchSize: env.userDocument.rebuildBatchSize, batchSize: env.userDocument.backfillBatchSize },
        signal,
      });
      return { ...source, ...access, access: "verified" };
    },
  });
  logger.info(
    result,
    operation === "source" ? "IAM initialization source committed" : "IAM initialization access completed",
  );
}

export async function run(args: string[], context: CommandContext = process) {
  try {
    await main(args, context);
  } catch (error) {
    const code =
      error instanceof Error && /^initialization-[a-z-]+$/.test(error.message)
        ? error.message
        : "initialization-failed";
    context.stderr.write(`${code}\n`);
    context.exitCode ||= 1;
  }
}
