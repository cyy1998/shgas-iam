import { parseArgs } from "node:util";
import {
  type InitializationInput,
  InitializationInputSchema,
  type InitializationSecrets,
  type initializeSourceFacts,
  resolveInitializationSecrets,
} from "@backend/directory/initialization/source";
import {
  createOrganizationDocumentCommandComposition,
  createUserDocumentCommandComposition,
} from "@backend/documents/jobs/documents/command";
import { closeMaintenanceResources, runMaintenanceCommandWithLifecycle } from "@backend/platform/runtime/maintenance";
import { type CommandContext, createCommandLogger } from "@backend/surfaces/ops/command-context";
import {
  parseInitializationCommandEnv,
  parseOrganizationDocumentBackfillCommandEnv,
  parseUserDocumentCommandEnv,
} from "@backend/surfaces/ops/env";
import { parseCommandDeadline } from "../deadline-option";

type CreateComposition = (options: { databaseUrl: string; deadlineMs: number; passwordHashRounds: number }) => {
  initializeSource: (
    input: InitializationInput,
    secrets: InitializationSecrets,
  ) => ReturnType<typeof initializeSourceFacts>;
  close: (reason: string) => Promise<void>;
};

async function main(args: string[], createComposition: CreateComposition, context: CommandContext) {
  const { values } = parseArgs({
    args,
    options: { input: { type: "string" }, "deadline-ms": { type: "string" } },
  });
  if (!values.input) throw new Error("initialization-invalid-arguments");
  const input = InitializationInputSchema.parse(await Bun.file(values.input).json());
  const secrets = resolveInitializationSecrets(context.env);
  const deadlineMs = parseCommandDeadline(values["deadline-ms"]);
  const env = parseInitializationCommandEnv(context.env, context.stderr);
  const logger = createCommandLogger(context, env);
  const shutdowns: Array<(reason: string) => void | Promise<void>> = [];
  const result = await runMaintenanceCommandWithLifecycle({
    signals: context,
    deadlineMs,
    shutdown: (reason) =>
      closeMaintenanceResources(shutdowns.map((shutdown) => Promise.resolve().then(() => shutdown(reason)))),
    async run(signal) {
      const initialization = createComposition({
        databaseUrl: env.databaseUrl,
        deadlineMs,
        passwordHashRounds: env.passwordHashRounds,
      });
      shutdowns.push(initialization.close);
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
      const source = await initialization.initializeSource(input, secrets);
      signal.throwIfAborted();
      const userDocument = await user.maintenance.backfillAllUsers({
        batchSize: userEnv.userDocument.backfillBatchSize,
        signal,
      });
      const organizationDocument = await organization.processor.backfillAllOrganizations({
        batchSize: organizationEnv.organizationDocument.backfillBatchSize,
        signal,
      });
      return { ...source, userDocument, organizationDocument, publication: "not-verified" };
    },
  });
  logger.info(result, "IAM initialization source committed");
}

export async function run(args: string[], createComposition: CreateComposition, context: CommandContext = process) {
  try {
    await main(args, createComposition, context);
  } catch (error) {
    const code =
      error instanceof Error && /^initialization-[a-z-]+$/.test(error.message)
        ? error.message
        : "initialization-failed";
    context.stderr.write(`${code}\n`);
    context.exitCode ||= 1;
  }
}
