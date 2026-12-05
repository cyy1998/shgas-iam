import { parseArgs } from "node:util";
import { LEGACY_CACHE_SCOPES } from "@backend/platform/runtime/maintenance";
import { z } from "zod";
import { hasRepeatedLongOptions } from "../arguments";
import { parseCommandDeadline } from "../deadline-option";

const ownerSchema = z.enum(["all", ...LEGACY_CACHE_SCOPES.map(({ owner }) => owner)]);
const modeSchema = z.enum(["inventory", "apply", "verify"]);

export function parseLegacyCacheArgs(argv: string[]) {
  const args = argv.filter((arg) => arg !== "--");
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: {
      owner: { type: "string" },
      "writers-stopped": { type: "boolean" },
      "deadline-ms": { type: "string" },
    },
  });
  if (hasRepeatedLongOptions(args) || positionals.length !== 1) throw new Error("Invalid legacy cache arguments");
  const mode = modeSchema.parse(positionals[0]);
  if (mode === "apply" && !values["writers-stopped"]) throw new Error("Legacy cache writers must be stopped");
  const owner = ownerSchema.parse(values.owner ?? "all");
  const deadlineMs = parseCommandDeadline(values["deadline-ms"], 300_000);
  return { mode, owner, deadlineMs };
}
