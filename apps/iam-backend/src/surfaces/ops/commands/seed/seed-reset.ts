import type { CommandContext } from "../../command-context";
import { reportCommandFailure } from "../command-failure";
import { type Reset, runSeedPipeline, type SeedPipelineCompositions } from "./seed-init";

export async function run(
  args: string[],
  compositions: SeedPipelineCompositions & { truncateApplicationData: Reset },
  context: CommandContext = process,
) {
  try {
    await runSeedPipeline(args, compositions, context, compositions.truncateApplicationData);
  } catch (error) {
    reportCommandFailure(context, error, "IAM seed reset failed.");
  }
}
