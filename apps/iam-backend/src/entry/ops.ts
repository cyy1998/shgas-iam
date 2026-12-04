import { runOps } from "@backend/surfaces/ops/bootstrap";
import { loadOpsEnvironment } from "@backend/surfaces/ops/env";

try {
  await runOps(process.argv.slice(2), process, () =>
    loadOpsEnvironment(new URL("../../env/ops/.env", import.meta.url)),
  );
} catch (error) {
  const unknown = error instanceof Error && error.message === "Unknown Ops command";
  process.exitCode = unknown ? 2 : process.exitCode || 1;
  process.stderr.write(
    unknown
      ? "Unknown Ops command; use iam-ops --help.\n"
      : "Ops command failed; inspect the command configuration and arguments.\n",
  );
}
