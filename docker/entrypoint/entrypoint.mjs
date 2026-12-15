import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assembleEntryEnv, ENTRY_DEFINITIONS, prepareArgvForBundle, SecretEnvError } from "./secrets.mjs";

const role = process.argv[2];
if (!Object.hasOwn(ENTRY_DEFINITIONS, role)) {
  console.error(`Usage: entrypoint.mjs <${Object.keys(ENTRY_DEFINITIONS).join("|")}> [...args]`);
  process.exit(2);
}

const { bundle, migrationsFolderEnv } = ENTRY_DEFINITIONS[role];
if (migrationsFolderEnv && !process.env[migrationsFolderEnv]) {
  process.env[migrationsFolderEnv] = resolve(import.meta.dirname, "migrations");
}

try {
  assembleEntryEnv(role);
} catch (error) {
  if (!(error instanceof SecretEnvError)) throw error;
  console.error(error.message);
  process.exit(1);
}

const target = resolve(import.meta.dirname, bundle);
prepareArgvForBundle(process.argv, target, 1);
await import(pathToFileURL(target).href);
