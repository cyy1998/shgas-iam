import type { DbClient } from "@backend/platform/db";
import type { DocumentPage } from "@iam/contracts-directory";
import { asc, count, eq, is, SQL, type SQLWrapper, sql } from "drizzle-orm";
import type { AnyPgColumn, PgTable, SelectedFieldsFlat } from "drizzle-orm/pg-core";

interface DirectoryOrder {
  readonly column: AnyPgColumn;
  readonly direction: "asc" | "desc";
}

function orderColumn(column: SQLWrapper, direction: DirectoryOrder["direction"]) {
  return sql`${column} ${direction === "asc" ? sql`ASC` : sql`DESC`} NULLS LAST`;
}

function directoryOrderBy(order: readonly DirectoryOrder[], id: AnyPgColumn) {
  return [...order.map(({ column, direction }) => orderColumn(column, direction)), asc(id)];
}

interface DirectorySelection {
  table: PgTable;
  id: AnyPgColumn;
  where: SQL;
  order: readonly DirectoryOrder[];
  selection: SelectedFieldsFlat;
}

export async function readDirectoryResults(
  db: DbClient,
  input: DirectorySelection & { pagination: DocumentPage | undefined; resultLimit: number },
) {
  if (input.pagination !== undefined) return await readDirectoryPage(db, input, input.pagination);

  const { table, id, where, order, selection, resultLimit } = input;
  const rows = await db
    .select(selection)
    .from(table)
    .where(where)
    .orderBy(...directoryOrderBy(order, id))
    .limit(resultLimit + 1);
  return { rows, total: rows.length };
}

async function readDirectoryPage(db: DbClient, input: DirectorySelection, pagination: DocumentPage) {
  const { table, id, where, order, selection } = input;
  const sortKeys = order.map(({ column, direction }, index) => ({
    key: sql`${column}`.as(`sort_${index}`),
    direction,
  }));
  const matching = db.$with("matching").as(
    db
      .select({ id, ...Object.fromEntries(sortKeys.map(({ key }) => [key.fieldAlias, key])) })
      .from(table)
      .where(where),
  );
  function orderKeys(scope: "matching" | "page_keys", key: SQLWrapper) {
    const columns = sortKeys.map(({ key, direction }) =>
      orderColumn(sql`${sql.identifier(scope)}.${sql.identifier(key.fieldAlias)}`, direction),
    );
    return sql.join([...columns, asc(key)], sql`, `);
  }
  const pageKeys = db
    .select()
    .from(matching)
    .orderBy(orderKeys("matching", matching.id))
    .limit(pagination.pageSize)
    .offset(pagination.offset)
    .as("page_keys");
  const page = db.$with("page").as(
    db
      .select({
        id: pageKeys.id,
        ordinal: sql`row_number() OVER (ORDER BY ${orderKeys("page_keys", pageKeys.id)})`.as("ordinal"),
      })
      .from(pageKeys),
  );
  const total = db.$with("total").as(db.select({ count: count().as("count") }).from(matching));

  const payloadSelection = Object.fromEntries(
    Object.entries(selection).map(([name, field]) => [name, is(field, SQL) ? field.as(name) : field]),
  );
  // The correlated limit preserves one primary-key lookup per page row in generic plans.
  const payload = db.select(payloadSelection).from(table).where(eq(id, page.id)).limit(1).as("payload");
  const payloadFields = Object.fromEntries(Object.keys(selection).map((name) => [name, payload[name]]));

  // The aggregate remains present even when there are no matching page keys.
  const rows = await db
    .with(matching, page, total)
    .select({ ...payloadFields, pageDocumentId: page.id, pageTotal: total.count })
    .from(total)
    .leftJoin(page, sql`true`)
    .leftJoinLateral(payload, sql`true`)
    .orderBy(page.ordinal);
  const exactTotal = rows[0]?.pageTotal;
  if (exactTotal === undefined) throw new Error("Directory page count is missing");
  return {
    rows: rows.filter(({ pageDocumentId }) => pageDocumentId !== null),
    total: exactTotal,
  };
}
