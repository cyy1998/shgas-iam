import { readFile } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

const querySecret = /([?&](?:code|token|session|ticket|state|ssoReturn|oidcReturn|loginId)=)[^&#\s"']+/gi;
const headerName = "(?:authorization|cookie|set-cookie)";
const headerSecret = new RegExp(`(${headerName}\\s*:\\s*)[^\\r\\n]+`, "gi");
const unfinishedHeader = new RegExp(`${headerName}(?:\\s*:\\s*|\\s*)$`, "i");

export interface ManagedIamInput {
  environment: "shrq-srv-test" | "shrq-srv-prod";
  origin: string;
  database: string;
  databaseUrl: string;
  admin: { username: string; password: string };
  redis: { host: string; port: number; db: number; username?: string; password?: string };
}

export function parseManagedIamInput(raw: unknown): ManagedIamInput {
  const value = raw as ManagedIamInput;
  try {
    if (
      !["shrq-srv-test", "shrq-srv-prod"].includes(value.environment) ||
      typeof value.admin?.username !== "string" ||
      !value.admin.username ||
      typeof value.admin.password !== "string" ||
      !value.admin.password
    )
      throw new Error();
    const origin = new URL(value.origin),
      database = new URL(value.databaseUrl);
    if (
      !["http:", "https:"].includes(origin.protocol) ||
      origin.origin !== value.origin ||
      origin.username ||
      origin.password ||
      !["postgres:", "postgresql:"].includes(database.protocol) ||
      decodeURIComponent(database.pathname.slice(1)) !== value.database ||
      value.database !== `iam_${value.environment.replaceAll("-", "_")}`
    )
      throw new Error();
    if (
      typeof value.redis?.host !== "string" ||
      !value.redis.host ||
      !Number.isInteger(value.redis.port) ||
      value.redis.port < 1 ||
      value.redis.port > 65535 ||
      !Number.isInteger(value.redis.db) ||
      value.redis.db < 0 ||
      value.redis.db > 15 ||
      (value.redis.password !== undefined && typeof value.redis.password !== "string") ||
      (value.redis.username !== undefined && typeof value.redis.username !== "string")
    )
      throw new Error();
    return value;
  } catch {
    throw new Error("托管 IAM 输入必须对应本次正式初始化的环境、账号、IAM 数据库和 Redis 映射");
  }
}

export async function readManagedIamInput(file = process.env.IAM_MANAGED_ACCEPTANCE_INPUT_FILE) {
  if (!file) throw new Error("IAM_MANAGED_ACCEPTANCE_INPUT_FILE 必须指向本次正式初始化后的私有输入");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new Error("无法读取 IAM 正式托管验收私有输入");
  }
  return parseManagedIamInput(raw);
}

export function managedIamFailure(error: unknown, input: ManagedIamInput) {
  const format = (value: unknown): string =>
    value instanceof AggregateError
      ? [value.message, ...value.errors.map(format)].join("\n")
      : value instanceof Error
        ? value.message
        : "managed-iam-journey-failed";
  return new Error(redactManagedIamText(format(error), input));
}

function privateValues(input: ManagedIamInput) {
  const database = new URL(input.databaseUrl);
  return [
    ...new Set(
      [
        input.admin.password,
        JSON.stringify(input.admin.password).slice(1, -1),
        input.databaseUrl,
        database.password,
        decodeURIComponent(database.password),
        input.redis.password ?? "",
      ].filter(Boolean),
    ),
  ].sort((left, right) => right.length - left.length);
}

function redactManagedIamText(text: string, input: ManagedIamInput) {
  for (const value of privateValues(input)) text = text.replaceAll(value, "[REDACTED]");
  return text.replace(querySecret, "$1[REDACTED]").replace(headerSecret, "$1[REDACTED]");
}

export function createManagedIamOutputFilter(input: ManagedIamInput) {
  const values = privateValues(input);
  return () => {
    const decoder = new StringDecoder("utf8");
    const redactValues = values.map(createLiteralRedactor);
    let partialLine = "";
    let partialHeader = "";
    return (chunk: Buffer | null) => {
      const done = chunk === null;
      let text = done ? decoder.end() : decoder.write(chunk);
      for (const redactValue of redactValues) text = redactValue(text, done);

      // Query values end on the same line, and headers can continue after whitespace.
      text = partialLine + text;
      const lineEnd = done ? text.length : text.lastIndexOf("\n") + 1;
      partialLine = text.slice(lineEnd);
      text = partialHeader + text.slice(0, lineEnd).replace(querySecret, "$1[REDACTED]");
      let headerEnd = done ? text.length : (unfinishedHeader.exec(text)?.index ?? text.length);
      for (const match of text.matchAll(headerSecret)) {
        if (match.index >= headerEnd) break;
        headerEnd = Math.max(headerEnd, match.index + match[0].length);
      }
      partialHeader = text.slice(headerEnd);
      return text.slice(0, headerEnd).replace(headerSecret, "$1[REDACTED]");
    };
  };
}

function createLiteralRedactor(value: string) {
  let pending = "";
  return (text: string, done: boolean) => {
    text = pending + text;
    let start = 0;
    let output = "";
    for (let index = text.indexOf(value); index !== -1; index = text.indexOf(value, start)) {
      output += `${text.slice(start, index)}[REDACTED]`;
      start = index + value.length;
    }
    // Keep enough text to detect a private value that crosses a chunk or line boundary.
    const end = done ? text.length : Math.max(start, text.length - value.length + 1);
    pending = text.slice(end);
    return output + text.slice(start, end);
  };
}
