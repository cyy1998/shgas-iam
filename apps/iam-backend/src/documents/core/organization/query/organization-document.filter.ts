import type { FilterForShape, ParsedFilter } from "@backend/documents/filter-engine";
import { createSqlFilterEngine, type FilterPathHooks, textArray } from "@backend/documents/filter-engine/sql";
import { organizationDocuments as table } from "@backend/platform/db/schema/public";
import {
  DocumentPaginationSchema,
  organizationDocumentSelection,
  organizationDocumentSorting,
} from "@iam/contracts-directory";
import { type SQLWrapper, sql } from "drizzle-orm";
import type { z } from "zod";
import { ORGANIZATION_DOCUMENT_STRUCTURE } from "../schema";
import { organizationScalarColumns } from "./organization-document.projection";

type OrganizationFilterFields = typeof ORGANIZATION_DOCUMENT_STRUCTURE.fields;
export type OrganizationDocumentFilter = FilterForShape<OrganizationFilterFields>;
export type ParsedOrganizationDocumentFilter = ParsedFilter<OrganizationFilterFields>;
const engine = createSqlFilterEngine(ORGANIZATION_DOCUMENT_STRUCTURE);
export const OrganizationDocumentRequestSchema = DocumentPaginationSchema.safeExtend({
  filter: engine.parsedFilterSchema.optional(),
  select: organizationDocumentSelection.parsedSelectSchema.optional(),
  sort: organizationDocumentSorting.sortSchema.optional(),
})
  .strict()
  .brand<"OrganizationDocumentRequest">();
export type ParsedOrganizationDocumentRequest = z.output<typeof OrganizationDocumentRequestSchema>;

function scalarCondition(column: SQLWrapper): FilterPathHooks {
  return {
    compileCondition(condition) {
      if (condition.op === "eq") return sql`${column} IS NOT NULL AND ${column} = ${condition.value}`;
      if (condition.op !== "in") return undefined;
      const [first] = condition.value;
      const values =
        typeof first === "string"
          ? textArray(condition.value as string[])
          : sql`ARRAY[${sql.join(
              condition.value.map((value) =>
                typeof value === "number" ? sql`${value}::integer` : sql`${value}::boolean`,
              ),
              sql`, `,
            )}]`;
      return sql`${column} IS NOT NULL AND ${column} = ANY(${values})`;
    },
  };
}

const paths: Record<string, FilterPathHooks> = {
  ...Object.fromEntries(
    Object.entries(organizationScalarColumns).map(([field, column]) => [field, scalarCondition(column)]),
  ),
  path: {
    compileExists({ alias, compileWhere }) {
      const node = sql.identifier(alias);
      return sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${table.path}) AS ${node}(value)
        WHERE ${compileWhere(sql`${node}.value`)})`;
    },
  },
  "path.code": {
    extractCandidate(condition) {
      if (condition.op === "eq") return [sql`${table.pathCodes} @> ${textArray([condition.value as string])}`];
      if (condition.op === "in") return [sql`${table.pathCodes} && ${textArray(condition.value as string[])}`];
    },
  },
};

export function compileOrganizationDocumentFilter(filter: ParsedOrganizationDocumentFilter) {
  return engine.compile(filter, { paths });
}
