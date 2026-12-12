import type { DbClient } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import type { DocumentPage } from "@iam/contracts-directory";

export type DirectoryQueryRunner = <T>(read: (db: DbClient) => Promise<T>) => Promise<T>;
export type DirectoryQuerySource = DbClient | DirectoryQueryRunner;

export function toDirectoryQueryRunner(source: DirectoryQuerySource): DirectoryQueryRunner {
  return typeof source === "function" ? source : (read) => read(source);
}

export interface DirectoryReadFailure {
  readonly failureStage: "queue" | "query" | "integrity";
  readonly errorClass: string;
  readonly sqlState?: string;
  readonly documentId?: number;
  readonly failurePath?: string;
}

export class DirectoryIntegrityError extends Error {
  constructor(
    readonly failurePath: string,
    readonly documentId?: number,
    readonly invalidValueError?: unknown,
  ) {
    super("Published directory data failed an integrity check");
  }
}

export function describeDirectoryReadFailure(error: unknown, stage: "query" | "integrity"): DirectoryReadFailure {
  const integrity = error instanceof DirectoryIntegrityError ? error : undefined;
  const original = integrity?.invalidValueError ?? error;
  const errorClass = original instanceof Error ? original.constructor.name : "UnknownError";
  const sqlState = extractPostgresError(original)?.code;
  return {
    failureStage: integrity ? "integrity" : stage,
    errorClass,
    ...(sqlState === undefined ? {} : { sqlState }),
    ...(integrity?.documentId === undefined ? {} : { documentId: integrity.documentId }),
    ...(integrity === undefined ? {} : { failurePath: integrity.failurePath }),
  };
}

export async function searchDirectory<Row, Item>(input: {
  pagination: DocumentPage | undefined;
  resultLimit: number;
  read: () => Promise<{ rows: readonly Row[]; total: number }>;
  project: (row: Row) => Item;
  unavailable: (failure: DirectoryReadFailure) => Error;
  resultTooLarge: () => Error;
}) {
  let result: Awaited<ReturnType<typeof input.read>>;
  try {
    result = await input.read();
  } catch (error) {
    throw input.unavailable(describeDirectoryReadFailure(error, "query"));
  }
  const { pagination } = input;
  if (pagination === undefined && result.rows.length > input.resultLimit) throw input.resultTooLarge();
  try {
    const items = result.rows.map(input.project);
    return { items, total: result.total, page: pagination?.page ?? null, pageSize: pagination?.pageSize ?? null };
  } catch (error) {
    throw input.unavailable(describeDirectoryReadFailure(error, "integrity"));
  }
}
