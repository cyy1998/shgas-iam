import { spawnSync } from "node:child_process";
import process from "node:process";

export function pnpmCommand(pnpmCli: string, args: readonly string[]) {
  return /\.[cm]?js$/i.test(pnpmCli)
    ? { executable: process.execPath, args: [pnpmCli, ...args] }
    : { executable: pnpmCli, args };
}

export function runPnpmCommand(pnpmCli: string, args: readonly string[]) {
  const command = pnpmCommand(pnpmCli, args);
  return spawnSync(command.executable, command.args, {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
  });
}
