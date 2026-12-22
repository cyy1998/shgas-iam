import { isRootRelativeNavigation } from "@iam/contracts-core";
import { z } from "zod";
import { redisUrlString } from "./redis/config";

const envRules = {
  httpUrl: "must be an HTTP(S) URL with a hostname",
  origin: "must be an HTTP(S) origin without credentials, path, query or fragment",
  postgresUrl: "must be a PostgreSQL URL",
  rootRelativePath: "must be a safe root-relative path",
  nonEmpty: "must not be blank",
  hostname: "must be a hostname without whitespace or slashes",
  namespace: "must contain only letters, digits, underscores, colons or hyphens",
  boolean: "must be one of 1, true, yes, on, 0, false, no or off",
  hexPeppers: "must be a non-empty JSON object of key versions mapped to 32-byte hex peppers",
  activePepperVersion: "must exist in the configured pepper map",
  integer: "must be a decimal integer within the safe integer range",
};
const sharedRuleDescriptions = new Set(Object.values(envRules));

const issueDescriptions: Partial<Record<z.core.$ZodIssue["code"], string>> = {
  invalid_type: "must be present and have the expected type",
  invalid_value: "must be an allowed value",
  invalid_format: "must have the expected format",
  too_small: "must meet the minimum limit",
  too_big: "must meet the maximum limit",
};

function hasInvalidUrlCharacter(value: string): boolean {
  return (
    /[\s\\]/u.test(value) ||
    [...value].some((character) => character.charCodeAt(0) <= 0x20 || character.charCodeAt(0) === 0x7f)
  );
}

export function httpUrlString() {
  return z
    .string()
    .trim()
    .refine(
      (value) => /^https?:\/\/[^/?#]/iu.test(value) && !hasInvalidUrlCharacter(value) && !!URL.parse(value)?.hostname,
      envRules.httpUrl,
    );
}

export function optionalHttpUrlString() {
  return optionalNonEmptyString().pipe(httpUrlString().optional());
}

export function httpOriginString() {
  return z
    .string()
    .refine(
      (value) =>
        !hasInvalidUrlCharacter(value) && /^https?:\/\/[^/?#@]+\/?$/iu.test(value) && !!URL.parse(value)?.hostname,
      envRules.origin,
    )
    .transform((value) => new URL(value).origin);
}

export function postgresUrlString() {
  return z
    .string()
    .trim()
    .refine((value) => {
      if (hasInvalidUrlCharacter(value) || !/^postgres(?:ql)?:/iu.test(value)) return false;

      const [, prefix, authority] = /^(postgres(?:ql)?:\/\/)([^/?#]*)/iu.exec(value) ?? [];
      if (!prefix || !authority) return URL.canParse(value);

      const hostStart = authority.lastIndexOf("@") + 1;
      const hosts = authority.slice(hostStart);
      if (!hosts.includes(",")) return URL.canParse(value);

      // PostgreSQL allows separate ports for each host in a single URI authority.
      const credentials = authority.slice(0, hostStart);
      const suffix = value.slice(prefix.length + authority.length);
      return hosts.split(",").every((host) => URL.canParse(`${prefix}${credentials}${host || "localhost"}${suffix}`));
    }, envRules.postgresUrl);
}

export function rootRelativePathString(
  defaultValue: string,
  options?: { stripTrailingSlash?: boolean; trim?: boolean },
) {
  return z
    .string()
    .optional()
    .transform((value) => {
      if (value === undefined) return defaultValue;
      const trimmed = value.trim();
      if (!trimmed) return defaultValue;
      return options?.trim ? trimmed : value;
    })
    .refine(isRootRelativeNavigation, envRules.rootRelativePath)
    .transform((value) => (options?.stripTrailingSlash ? value.replace(/^(\/[^?#]*?)\/+(?=[?#]|$)/u, "$1") : value));
}

export function nodeEnvSchema() {
  return z.enum(["development", "test", "production"]).default("development");
}

export function logLevelSchema() {
  return z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info");
}

export function logFormatSchema() {
  return z.enum(["auto", "json", "pretty"]).default("auto");
}

export function booleanString(defaultValue: boolean) {
  return optionalBooleanString().transform((value) => value ?? defaultValue);
}

export function optionalBooleanString() {
  return optionalNonEmptyString().pipe(
    z
      .stringbool({
        truthy: ["1", "true", "yes", "on"],
        falsy: ["0", "false", "no", "off"],
        error: envRules.boolean,
      })
      .optional(),
  );
}

export function intString(options: { default?: number; min?: number; max?: number } = {}) {
  let integer = z.int(envRules.integer);
  if (options.min !== undefined) integer = integer.min(options.min);
  if (options.max !== undefined) integer = integer.max(options.max);

  return optionalNonEmptyString()
    .transform((value, ctx) => {
      if (value === undefined && options.default !== undefined) return options.default;
      if (value !== undefined && /^-?\d+$/u.test(value)) return Number(value);
      ctx.addIssue({ code: "custom", message: envRules.integer });
      return z.NEVER;
    })
    .pipe(integer);
}

export function portString(defaultPort: number) {
  return intString({ default: defaultPort, min: 1, max: 65_535 });
}

export function optionalIntString({ min = 1, max }: { min?: number; max?: number } = {}) {
  return optionalNonEmptyString().pipe(intString({ min, max }).optional());
}

export function optionalStringList() {
  return optionalNonEmptyString().transform((value) =>
    value
      ?.split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

export function optionalNonEmptyString() {
  return z
    .string()
    .optional()
    .transform((value) => value?.trim() || undefined);
}

export function nonEmptyString() {
  return z.string().trim().min(1, envRules.nonEmpty);
}

export function nonEmptyStringWithDefault(defaultValue: string) {
  return optionalNonEmptyString()
    .transform((value) => value ?? defaultValue)
    .pipe(nonEmptyString());
}

function configuredHostnameString() {
  return z.string().regex(/^[^\s/]+$/u, envRules.hostname);
}

export function optionalHostnameString() {
  return optionalNonEmptyString().pipe(configuredHostnameString().optional());
}

export function hostnameString(defaultValue: string) {
  return nonEmptyStringWithDefault(defaultValue).pipe(configuredHostnameString());
}

export function namespaceString(defaultValue: string) {
  return z
    .string()
    .trim()
    .regex(/^[\w:-]+$/u, envRules.namespace)
    .prefault(defaultValue);
}

const pepperKeyVersion = z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/u);
const hexPepperRecord = z.record(pepperKeyVersion, z.string().regex(/^[a-fA-F0-9]{64}$/u));

export function hexPeppersJson(formatRule: string) {
  return z.string().transform((value, ctx) => {
    try {
      const parsed = hexPepperRecord.safeParse(JSON.parse(value));
      if (parsed.success && Object.keys(parsed.data).length > 0) {
        return new Map(Object.entries(parsed.data).map(([version, pepper]) => [version, Buffer.from(pepper, "hex")]));
      }
    } catch {
      // Report only the fixed format rule below.
    }
    ctx.addIssue({ code: "custom", message: formatRule });
    return z.NEVER;
  });
}

export function validateActivePepperVersion(
  peppers: ReadonlyMap<string, Buffer>,
  activeVersion: string,
  ctx: z.RefinementCtx,
  field: string,
  message = envRules.activePepperVersion,
) {
  if (!peppers.has(activeVersion)) ctx.addIssue({ code: "custom", path: [field], message });
}

export interface DatabasePoolConfig {
  max: number;
  idleTimeoutSeconds?: number;
  connectTimeoutSeconds?: number;
  statementTimeoutMs?: number;
}

export const backendEnvFields = {
  clientSsoSecretPeppers: hexPeppersJson(envRules.hexPeppers),
  clientSsoSecretActiveKeyVersion: nonEmptyStringWithDefault("v1"),
  databaseUrl: postgresUrlString(),
  dbPoolMax: intString({ default: 10, min: 1, max: 200 }),
  dbIdleTimeoutSeconds: optionalIntString({ min: 0 }),
  dbConnectTimeoutSeconds: optionalIntString(),
  dbStatementTimeoutMs: optionalIntString(),
  httpDrainTimeoutMs: intString({ default: 5_000, min: 1 }),
  httpIdleTimeoutSeconds: optionalIntString({ min: 0, max: 255 }),
  httpMaxRequestBodyBytes: optionalIntString({ min: 1_024 }),
  redisUrl: redisUrlString(),
  redisCommandTimeoutMs: intString({ default: 3_000, min: 1 }),
  redisMaxRetriesPerRequest: intString({ default: 20, min: 0 }),
  nodeEnv: nodeEnvSchema(),
  logLevel: logLevelSchema(),
  logFormat: logFormatSchema(),
  logExtraRedactPaths: optionalStringList(),
  clientCacheTtlSeconds: intString({ default: 30, min: 1 }),
  passwordHashRounds: intString({ default: 10, min: 4, max: 31 }),
  sessionKernelNamespace: namespaceString("iam:session"),
};

export class EnvConfigurationError extends Error {}

type EnvParseOptions = {
  label: string;
  writeError?: (message: string) => void;
  includeRuleDescriptions?: boolean;
  /** Fixed rule descriptions declared in code and safe to display in startup diagnostics. */
  ruleDescriptions?: readonly string[];
};

export function parseEnvSchema<T extends z.ZodObject>(
  schema: T,
  source: unknown,
  options: EnvParseOptions,
): z.output<T> {
  const result = schema.safeParse(source);
  if (result.success) return result.data;

  const summary = `Invalid ${options.label} configuration`;
  const fields = new Map<string, Set<string>>();
  const shape = schema.shape;
  for (const issue of result.error.issues) {
    const key = issue.path[0];
    // A refinement can put submitted values in its message or issue path.
    const field = typeof key === "string" && Object.hasOwn(shape, key) ? key : "environment";
    const description =
      sharedRuleDescriptions.has(issue.message) || options.ruleDescriptions?.includes(issue.message)
        ? issue.message
        : (issueDescriptions[issue.code] ?? "must satisfy a configuration rule");
    const descriptions = fields.get(field) ?? new Set<string>();
    descriptions.add(description);
    fields.set(field, descriptions);
  }
  const details = [...fields].map(([field, descriptions]) =>
    options.includeRuleDescriptions === false ? field : `${field} ${[...descriptions].join(" / ")}`,
  );
  const message = `${summary}: ${details.join(", ")}`;
  if (options.writeError) {
    options.writeError(`${message}\n`);
    throw new Error(summary);
  }
  throw new EnvConfigurationError(message);
}
