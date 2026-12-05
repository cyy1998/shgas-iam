export function hasRepeatedLongOptions(args: readonly string[]) {
  const flags = args.filter((arg) => arg.startsWith("--")).map((arg) => arg.split("=")[0]);
  return new Set(flags).size !== flags.length;
}
