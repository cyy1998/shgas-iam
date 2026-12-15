import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { createDrizzle, type Database } from "./index";

type MaintenanceScope = "user" | "organization" | "session" | "db-migrate" | "seed-reset" | "callback";

// postgres.js gives URL query parameters precedence over connection options.
export function maintenanceUrl(databaseUrl: string) {
  const hashIndex = databaseUrl.indexOf("#");
  const withoutHash = hashIndex === -1 ? databaseUrl : databaseUrl.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : databaseUrl.slice(hashIndex);
  const queryIndex = withoutHash.indexOf("?");
  if (queryIndex === -1) return databaseUrl;
  const base = withoutHash.slice(0, queryIndex);
  const params = new URLSearchParams(withoutHash.slice(queryIndex + 1));
  params.delete("application_name");
  params.delete("statement_timeout");
  const query = params.toString();
  return `${base}${query ? `?${query}` : ""}${hash}`;
}

export function createMaintenancePostgresResources(options: {
  databaseUrl: string;
  deadlineMs: number;
  scope?: MaintenanceScope;
  invocationId?: string;
}) {
  const applicationName = invocationApplicationName(options.scope, options.invocationId ?? randomUUID());
  const client = postgres(maintenanceUrl(options.databaseUrl), {
    max: 1,
    connect_timeout: 2,
    onnotice: () => {},
    connection: { application_name: applicationName, statement_timeout: options.deadlineMs },
  });
  const db = createDrizzle(client);
  let closing: Promise<void> | undefined;

  return {
    db,
    applicationName,
    close(reason: string) {
      closing ??= closeInvocation({ ...options, applicationName, client, cancel: reason !== "command-completed" });
      return closing;
    },
  };
}

export interface MaintenanceDatabaseOptions {
  databaseUrl: string;
  statementTimeoutMs?: number;
  signal?: AbortSignal;
}

export async function withMaintenanceDatabase<T>(
  scope: "db-migrate" | "seed-reset",
  { databaseUrl, statementTimeoutMs = 300_000, signal }: MaintenanceDatabaseOptions,
  run: (db: Database) => Promise<T>,
) {
  signal?.throwIfAborted();
  const resources = createMaintenancePostgresResources({ databaseUrl, deadlineMs: statementTimeoutMs, scope });
  const abort = () => {
    // The finally block awaits the same close promise after the query unwinds.
    void resources.close("aborted").catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const result = await run(resources.db);
    signal?.throwIfAborted();
    return result;
  } finally {
    signal?.removeEventListener("abort", abort);
    await resources.close("command-completed");
  }
}

/** Called by the owner after its isolated process has stopped, including forced termination. */
export async function closeMaintenancePostgresInvocation(options: {
  databaseUrl: string;
  scope: "user" | "organization";
  invocationId: string;
}) {
  await closeInvocation({
    ...options,
    applicationName: invocationApplicationName(options.scope, options.invocationId),
    cancel: true,
    confirmStopped: true,
  });
}

function invocationApplicationName(scope: MaintenanceScope = "organization", invocationId: string) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(invocationId))
    throw new Error("A PostgreSQL maintenance invocation requires a UUID");
  // Leave space for "-cancel" within PostgreSQL's 63-byte limit.
  const name = `iam-${scope === "organization" ? "org" : scope}-${invocationId}`;
  if (Buffer.byteLength(name) > 55) throw new Error("PostgreSQL maintenance application name too long");
  return name;
}

async function closeInvocation(options: {
  databaseUrl: string;
  applicationName: string;
  client?: ReturnType<typeof postgres>;
  cancel: boolean;
  confirmStopped?: boolean;
}) {
  const { applicationName } = options;
  // Postgres.js end({timeout}) sends a graceful socket end, which cannot
  // stop a server-side blocked statement. Cancel this invocation before end.
  const failures: unknown[] = [];
  const cancellation =
    options.cancel || options.confirmStopped
      ? postgres(maintenanceUrl(options.databaseUrl), {
          max: 1,
          connect_timeout: 2,
          connection: { application_name: `${applicationName}-cancel`, statement_timeout: 1000 },
        })
      : undefined;
  if (cancellation) {
    try {
      if (options.confirmStopped) {
        const deadline = performance.now() + 2000;
        let canceled = false;
        while (true) {
          const rows = await cancellation`SELECT pid FROM pg_stat_activity WHERE application_name=${applicationName}
              AND datname=current_database() AND usename=current_user`;
          if (rows.length === 0) break;
          if (options.cancel && !canceled) {
            await cancelInvocation(cancellation, applicationName);
            canceled = true;
          }
          if (performance.now() >= deadline) throw new Error("PostgreSQL maintenance invocation did not stop");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      } else if (options.cancel) await cancelInvocation(cancellation, applicationName);
    } catch (error) {
      failures.push(error);
    } finally {
      try {
        await cancellation.end({ timeout: 1 });
      } catch (error) {
        failures.push(error);
      }
    }
  }
  try {
    await options.client?.end({ timeout: 1 });
  } catch (error) {
    failures.push(error);
  }
  if (failures.length) throw new AggregateError(failures, "PostgreSQL maintenance shutdown failed");
}

async function cancelInvocation(control: ReturnType<typeof postgres>, applicationName: string) {
  await control`SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE application_name=${applicationName}
    AND datname=current_database() AND usename=current_user AND state='active'`;
}
