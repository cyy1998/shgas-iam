import { isRootRelativeNavigation } from "@iam/contracts";
import { z } from "zod";

const envRules = {
  httpUrl: "must be an HTTP(S) URL with a hostname",
  origin: "must be an HTTP(S) origin without credentials, path, query or fragment",
  postgresUrl: "must be a PostgreSQL URL",
  rootRelativePath: "must be a safe root-relative path",
  nonEmpty: "must not be blank",
  hostname: "must be a hostname without whitespace or slashes",
  namespace: "must contain only letters, digits, underscores, colons or hyphens",
  boolean: "must be one of 1, true, yes, on, 0, false, no or off",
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
    .regex(/^[^\\\s]+$/u)
    .refine((value) => {
      const url = URL.parse(value);
      return (
        (url?.protocol === "http:" || url?.protocol === "https:") &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash &&
        !url.username &&
        !url.password
      );
    }, envRules.origin)
    .transform((value) => new URL(value).origin);
}

export function postgresUrlString() {
  return z
    .string()
    .trim()
    .refine((value) => {
      if (hasInvalidUrlCharacter(value)) return false;
      const protocol = URL.parse(value)?.protocol;
      return protocol === "postgres:" || protocol === "postgresql:";
    }, envRules.postgresUrl);
}

export function rootRelativePathString(defaultValue: string, options?: { stripTrailingSlash?: boolean }) {
  return nonEmptyStringWithDefault(defaultValue)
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
  return optionalNonEmptyString().transform((value) => value ?? defaultValue);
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
    .default(defaultValue);
}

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
  throw new Error(message);
}
