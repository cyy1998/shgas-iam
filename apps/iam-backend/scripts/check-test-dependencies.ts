import { resolve, sep } from "node:path";

const backend = resolve(import.meta.dir, "..");
if (process.cwd() === backend || Bun.argv.some((arg) => resolve(arg).startsWith(backend + sep))) {
  try {
    Bun.resolveSync("@iam/test-support/assertions", backend);
  } catch (cause) {
    throw new Error("Backend test dependencies missing. Run pnpm install --frozen-lockfile at the workspace root.", {
      cause,
    });
  }
}
