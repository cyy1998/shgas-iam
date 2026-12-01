import { describe, expect, test } from "bun:test";
import {
  booleanString,
  hostnameString,
  httpOriginString,
  httpUrlString,
  logFormatSchema,
  logLevelSchema,
  namespaceString,
  nodeEnvSchema,
  nonEmptyString,
  nonEmptyStringWithDefault,
  optionalHostnameString,
  optionalHttpUrlString,
  optionalNonEmptyString,
  parseEnvSchema,
  postgresUrlString,
  rootRelativePathString,
} from "@iam/runtime/env-schema";
import { z } from "zod";

describe("environment value schemas", () => {
  test.each([
    [undefined, true, true],
    [undefined, false, false],
    ["  ", true, true],
    ["  ", false, false],
    ["1", false, true],
    [" TRUE ", false, true],
    ["yes", false, true],
    ["on", false, true],
    ["false", true, false],
    ["0", true, false],
    ["unknown", true, false],
  ])("parses %s with default %s as %s", (value, defaultValue, expected) => {
    expect(booleanString(defaultValue).parse(value)).toBe(expected);
  });

  test("omits absent or blank optional strings and trims configured values", () => {
    const schema = optionalNonEmptyString();
    expect(schema.parse(undefined)).toBeUndefined();
    expect(schema.parse("")).toBeUndefined();
    expect(schema.parse("  \t ")).toBeUndefined();
    expect(schema.parse("  configured-value  ")).toBe("configured-value");
  });

  test.each([
    "http://10.0.0.1:8080/send?mode=sms",
    "https://[fd00::1]:8443/send",
    "http://localhost:8080",
    "http://sms-gateway/send",
    "https://sms.example.com/send",
  ])("accepts and trims HTTP endpoint %s", (value) => {
    expect(httpUrlString().parse(`  ${value}  `)).toBe(value);
  });

  test.each([
    "ftp://sms.example.com",
    "http:///send",
    "http:/send",
    "https://",
    "https://?mode=sms",
    "http://sms-gateway:invalid/send",
    "http://sms-gateway/send\u0000",
    "http://sms-gateway/send\u007f",
    "http://sms-gateway/se\tnd",
    "http://sms-gateway/send message",
    "http://sms-gateway/send\u00a0message",
    "http://sms-gateway\\send",
    "  ",
  ])("rejects malformed HTTP endpoint %j", (value) => {
    expect(httpUrlString().safeParse(value).success).toBe(false);
    if (value.trim()) expect(optionalHttpUrlString().safeParse(value).success).toBe(false);
  });

  test("omits absent or blank optional HTTP endpoints and validates configured endpoints", () => {
    const schema = optionalHttpUrlString();
    expect(schema.parse(undefined)).toBeUndefined();
    expect(schema.parse("  \t  ")).toBeUndefined();
    expect(schema.parse("  http://sms-gateway/send  ")).toBe("http://sms-gateway/send");
  });

  test.each([
    ["HTTPS://IAM-INTERNAL:443/", "https://iam-internal"],
    ["http://10.0.0.1:8080", "http://10.0.0.1:8080"],
    ["http://[fd00::1]", "http://[fd00::1]"],
    ["http://localhost", "http://localhost"],
  ])("normalizes IAM Entry origin %s", (value, expected) => {
    expect(httpOriginString().parse(value)).toBe(expected);
  });

  test.each([
    "not-an-origin",
    " https://iam-internal",
    "https://iam-internal ",
    "https://iam-internal\\",
    "ftp://iam-internal",
    "https://user:password@iam-internal",
    "https://iam-internal/path",
    "https://iam-internal?mode=login",
    "https://iam-internal#login",
  ])("rejects invalid IAM Entry origin %j", (value) => {
    expect(httpOriginString().safeParse(value).success).toBe(false);
  });

  test.each([
    "postgresql://iam:password@postgres.example.com:5432/iam",
    "postgres://10.0.0.1/iam",
    "postgresql://[fd00::1]/iam",
    "postgresql://postgres/iam",
    "postgresql:///iam?host=/var/run/postgresql",
  ])("accepts and trims PostgreSQL URL %s", (value) => {
    expect(postgresUrlString().parse(`  ${value}  `)).toBe(value);
  });

  test.each([
    "mysql://db/iam",
    "database",
    "postgresql://db:invalid/iam",
    "postgresql://db/iam\u001f",
    "postgresql://db/iam name",
    "postgresql://db\\iam",
  ])("rejects invalid PostgreSQL URL %j", (value) => {
    expect(postgresUrlString().safeParse(value).success).toBe(false);
  });

  test("uses the default path for missing and blank configuration", () => {
    const schema = rootRelativePathString("/portal/login");
    expect(schema.parse(undefined)).toBe("/portal/login");
    expect(schema.parse("  \t  ")).toBe("/portal/login");
    expect(schema.parse("  /portal/login/?next=/app#form  ")).toBe("/portal/login/?next=/app#form");
  });

  test("strips trailing path separators when configured and preserves the root path", () => {
    const schema = rootRelativePathString("/healthz/", { stripTrailingSlash: true });
    expect(schema.parse(undefined)).toBe("/healthz");
    expect(schema.parse("/")).toBe("/");
    expect(schema.parse("/healthz///?next=/#status")).toBe("/healthz?next=/#status");
  });

  test.each([
    "portal/login",
    "https://other.example",
    "//other.example",
    "/\\other.example",
    "/%2fother.example",
    "/portal/%5Clogin",
    "/portal/%0alogin",
    "/portal/..//other.example",
    "/portal/my login",
  ])("rejects unsafe root-relative navigation %j", (value) => {
    expect(rootRelativePathString("/portal/login").safeParse(value).success).toBe(false);
  });

  test("accepts configured Node environments and defaults only when unset", () => {
    const schema = nodeEnvSchema();
    expect(schema.parse(undefined)).toBe("development");
    for (const value of ["development", "test", "production"] as const) expect(schema.parse(value)).toBe(value);
    for (const value of ["prod", "Production", ""]) expect(schema.safeParse(value).success).toBe(false);
  });

  test("accepts Pino levels and formats and supplies logging defaults", () => {
    const level = logLevelSchema();
    const format = logFormatSchema();
    expect(level.parse(undefined)).toBe("info");
    expect(format.parse(undefined)).toBe("auto");
    for (const value of ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const) {
      expect(level.parse(value)).toBe(value);
    }
    for (const value of ["auto", "json", "pretty"] as const) expect(format.parse(value)).toBe(value);
    expect(level.safeParse("verbose").success).toBe(false);
    expect(format.safeParse("text").success).toBe(false);
  });

  test("trims required strings and rejects missing and blank strings", () => {
    const schema = nonEmptyString();
    expect(schema.parse("  configured-secret  ")).toBe("configured-secret");
    expect(schema.safeParse(undefined).success).toBe(false);
    expect(schema.safeParse("  \t  ").success).toBe(false);
  });

  test("uses the configured default for missing and blank strings", () => {
    const schema = nonEmptyStringWithDefault("fallback");
    expect(schema.parse(undefined)).toBe("fallback");
    expect(schema.parse("  \t  ")).toBe("fallback");
    expect(schema.parse("  configured-value  ")).toBe("configured-value");
  });

  test("trims hostnames and treats missing and blank hostnames as unset", () => {
    const optional = optionalHostnameString();
    const withDefault = hostnameString("0.0.0.0");
    expect(optional.parse(undefined)).toBeUndefined();
    expect(optional.parse("  \t  ")).toBeUndefined();
    expect(withDefault.parse(undefined)).toBe("0.0.0.0");
    expect(withDefault.parse("  \t  ")).toBe("0.0.0.0");
    expect(optional.parse("  iam-internal  ")).toBe("iam-internal");
    expect(withDefault.parse("  ::1  ")).toBe("::1");
    for (const value of ["iam internal", "iam/internal"]) {
      expect(optional.safeParse(value).success).toBe(false);
      expect(withDefault.safeParse(value).success).toBe(false);
    }
  });

  test("defaults an unset namespace and trims and validates configured namespaces", () => {
    const schema = namespaceString("iam:session");
    expect(schema.parse(undefined)).toBe("iam:session");
    expect(schema.parse("  iam:session-v2_blue  ")).toBe("iam:session-v2_blue");
    for (const value of ["  ", "iam/session", "iam:session blue"]) {
      expect(schema.safeParse(value).success).toBe(false);
    }
  });

  test("redacts submitted values from environment errors and stderr output", () => {
    const schema = z
      .object({
        DATABASE_URL: postgresUrlString(),
        SIGNATURE_KEY: z.string().refine(() => false, {
          error: (issue) => `Rejected key ${String(issue.input)}`,
        }),
      })
      .superRefine((value, ctx) => {
        ctx.addIssue({
          code: "custom",
          path: ["SIGNATURE_KEY", value.SIGNATURE_KEY],
          message: `Invalid signature key ${value.SIGNATURE_KEY}`,
        });
        ctx.addIssue({
          code: "custom",
          path: [value.SIGNATURE_KEY],
          message: `Invalid signature key ${value.SIGNATURE_KEY}`,
        });
      });
    const source = {
      DATABASE_URL: "mysql://iam:private-password@postgres/iam",
      SIGNATURE_KEY: "private-signature-key",
    };

    let error: unknown;
    try {
      parseEnvSchema(schema, source, { label: "Example" });
    } catch (cause) {
      error = cause;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(z.ZodError);
    const message = (error as Error).message;
    expect(message).toContain("Invalid Example configuration");
    expect(message).toContain("DATABASE_URL");
    expect(message).toContain("must be a PostgreSQL URL");
    expect(message).toContain("SIGNATURE_KEY");
    expect(message).not.toContain("private-password");
    expect(message).not.toContain(source.SIGNATURE_KEY);
    expect(message.match(/SIGNATURE_KEY/gu)).toHaveLength(1);

    const stderr: string[] = [];
    expect(() => parseEnvSchema(schema, source, { label: "Example", writeError: (line) => stderr.push(line) })).toThrow(
      /^Invalid Example configuration$/u,
    );
    expect(stderr).toEqual([`${message}\n`]);
  });

  test("preserves explicitly approved cross-field rule descriptions in diagnostics", () => {
    const rule = "DEADLINE must not exceed INTERVAL";
    const schema = z
      .object({
        DEADLINE: z.coerce.number(),
        INTERVAL: z.coerce.number(),
      })
      .refine(({ DEADLINE, INTERVAL }) => DEADLINE <= INTERVAL, { path: ["DEADLINE"], message: rule });
    const options = { label: "Worker", ruleDescriptions: [rule] };

    expect(parseEnvSchema(schema, { DEADLINE: "10", INTERVAL: "10" }, options)).toEqual({
      DEADLINE: 10,
      INTERVAL: 10,
    });
    expect(() => parseEnvSchema(schema, { DEADLINE: "20", INTERVAL: "10" }, options)).toThrow(rule);
  });
});
