export const TEST_POSTGRES_URL_ENV = "IAM_TEST_POSTGRES_URL";

const SYSTEM_DATABASES = new Set(["postgres", "template0", "template1"]);
const RUNTIME_DATABASE_ENV_PATTERN = /^IAM_(?:[A-Z0-9_]+_)?DATABASE_URL$/u;
const TEST_DATABASE_MARKER_PATTERN = /(?:^|[_-])test(?:$|[_-])/iu;

type ForbiddenEntry = Readonly<{ name: string; value: string | undefined }>;

export function requireDedicatedPostgresTestUrl(input: {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly forbidden?: readonly ForbiddenEntry[];
  readonly name?: string;
  readonly value: string;
}): string {
  const name = input.name ?? TEST_POSTGRES_URL_ENV;
  const parsed = parseUrl({ name, value: input.value });
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`${name} must use the postgres or postgresql protocol`);
  }
  const databaseName = decodeDatabaseName(parsed, name);
  if (!databaseName || SYSTEM_DATABASES.has(databaseName.toLowerCase())) {
    throw new Error(`${name} must name a dedicated, non-system test database`);
  }

  const identity = postgresDatabaseIdentity(parsed, name);
  for (const forbidden of collectForbiddenEntries(name, input.environment, input.forbidden)) {
    const value = forbidden.value?.trim();
    if (value && postgresDatabaseIdentity(parseUrl({ name: forbidden.name, value }), forbidden.name) === identity) {
      throw new Error(`${name} must not identify the same database as ${forbidden.name}`);
    }
  }

  if (!TEST_DATABASE_MARKER_PATTERN.test(databaseName)) {
    throw new Error(`${name} must name a database containing a test marker (such as iam_test or *_test)`);
  }

  return input.value;
}

export function requireDedicatedPostgresTestTemplate(input: {
  readonly databaseUrl: string;
  readonly templateName: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
}): string {
  const { databaseUrl, templateName, environment } = input;
  requireDedicatedPostgresTestUrl({ value: databaseUrl, environment });
  if (!/^[a-z][a-z0-9_]{0,62}$/u.test(templateName)) {
    throw new Error(`Invalid PostgreSQL test template name: ${templateName}`);
  }
  const templateUrl = new URL(databaseUrl);
  templateUrl.pathname = `/${templateName}`;
  return requireDedicatedPostgresTestUrl({
    name: "IAM_TEST_POSTGRES_TEMPLATE",
    value: templateUrl.href,
    environment,
    forbidden: [{ name: TEST_POSTGRES_URL_ENV, value: databaseUrl }],
  });
}

function collectForbiddenEntries(
  name: string,
  environment: Readonly<Record<string, string | undefined>> | undefined,
  explicitForbidden: readonly ForbiddenEntry[] | undefined,
) {
  const entries: { name: string; value: string }[] = [];
  const seen = new Set<string>();
  const add = (entryName: string, value: string | undefined) => {
    if (!entryName || entryName === name) return;
    const trimmed = value?.trim();
    if (!trimmed) return;
    const dedupeKey = `${entryName}\0${trimmed}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    entries.push({ name: entryName, value: trimmed });
  };

  for (const entry of explicitForbidden ?? []) {
    add(entry.name, entry.value);
  }

  if (environment) {
    add("DATABASE_URL", environment.DATABASE_URL);
    for (const [key, value] of Object.entries(environment)) {
      if (RUNTIME_DATABASE_ENV_PATTERN.test(key)) {
        add(key, value);
      }
    }
  }

  return entries;
}

function parseUrl(input: { name: string; value: string }) {
  let parsed: URL;
  try {
    parsed = new URL(input.value);
  } catch {
    throw new Error(`${input.name} must be a valid PostgreSQL URL`);
  }
  const host = decodeComponent(parsed.hostname, input.name);
  if (
    !host ||
    /[,/]/u.test(host) ||
    ["database", "dbname", "host", "hostaddr", "port"].some((key) => parsed.searchParams.has(key))
  ) {
    throw new Error(`${input.name} must identify PostgreSQL through its URL host and path`);
  }
  return parsed;
}

function decodeComponent(raw: string, name: string) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new Error(`${name} must be a valid PostgreSQL URL`);
  }
}

function decodeDatabaseName(parsed: URL, name: string) {
  const databaseName = decodeComponent(parsed.pathname.slice(1), name);
  if (databaseName.includes("/")) {
    throw new Error(`${name} must identify PostgreSQL through its URL host and path`);
  }
  return databaseName;
}

function postgresDatabaseIdentity(parsed: URL, name: string) {
  const host = decodeComponent(parsed.hostname, name).toLowerCase().replace(/\.$/u, "");
  const port = Number(parsed.port || "5432");
  return `${host}:${port}/${decodeDatabaseName(parsed, name)}`;
}
