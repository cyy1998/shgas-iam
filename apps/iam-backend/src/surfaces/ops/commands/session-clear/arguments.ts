import { parseArgs } from "node:util";
import { z } from "zod";
import { hasRepeatedLongOptions } from "../arguments";
import { parseCommandDeadline } from "../deadline-option";

export function parseSessionClearArgs(argv: string[]) {
  const args = argv.filter((arg) => arg !== "--");
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      "writers-stopped": { type: "boolean" },
      drained: { type: "boolean" },
      "deadline-ms": { type: "string" },
    },
  });
  if (hasRepeatedLongOptions(args) || positionals.length !== 1 || !values["writers-stopped"] || !values.drained)
    throw new Error("Explicit stopped and drained scope required");
  const mode = z.enum(["inventory", "apply", "verify"]).parse(positionals[0]);
  const deadlineMs = parseCommandDeadline(values["deadline-ms"], 300_000);
  return { mode, deadlineMs };
}
