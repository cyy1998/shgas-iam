import type { CommandContext } from "../command-context";

export function reportCommandFailure(context: CommandContext, error: unknown, message: string, usage?: string) {
  const invalid =
    error instanceof RangeError ||
    (error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS"));
  if (usage || invalid) {
    context.exitCode = 2;
    context.stderr.write(`${usage ?? "Invalid command arguments. Use --help."}\n`);
    return;
  }
  context.exitCode ||= 1;
  context.stderr.write(`${message}\n`);
}
