import { createDrizzle } from "@backend/platform/db";
import postgres from "postgres";

type PostgresRow = readonly (readonly [value: string, oid: number] | readonly [value: null, oid: number])[];
type PostgresRows = (
  query: string,
  params: readonly unknown[],
) => readonly PostgresRow[] | Promise<readonly PostgresRow[]>;

export function testPostgresClient(rowsFor: PostgresRows) {
  const client = postgres();
  return Object.assign(client, {
    json: JSON.stringify,
    unsafe(query: string, params: readonly unknown[]) {
      async function raw() {
        const rows = await rowsFor(query, params);
        return Object.assign(
          rows.map((row) => row.map(([value]) => (value === null ? null : Buffer.from(value)))),
          {
            columns:
              rows[0]?.map(([, type], index) => ({
                name: `column${index}`,
                type,
                parser: client.options.parsers[type],
              })) ?? [],
          },
        );
      }
      const result = raw();
      return Object.assign(result, { raw: () => result });
    },
  });
}

export function testDatabase(rowsFor: PostgresRows) {
  return createDrizzle(testPostgresClient(rowsFor));
}
