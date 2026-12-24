import type { FilterExpression, SearchFactShape, SearchObjectFact } from "@iam/contracts-core/document-filter";
import { createFilterEngine, type ParsedFilter } from "@iam/contracts-core/document-filter";
import { isSQLWrapper, type SQL, type SQLWrapper } from "drizzle-orm";
import { compileFilter, type FilterCompileContext } from "./filter-sql";

export {
  compileFilter,
  FILTER_MAX_CANDIDATE_CLAUSES,
  type FilterCompileContext,
  type FilterPathHooks,
  type FilterSqlScope,
  jsonbPathEqualsAny,
  textArray,
} from "./filter-sql";

export function createSqlFilterEngine<const Fields extends SearchFactShape>(structure: SearchObjectFact<Fields>) {
  const { filterSchema, parsedFilterSchema, parse, scope } = createFilterEngine(structure);

  /** Compile the result of parse or parsedFilterSchema using the caller's storage layout. */
  function compile(filter: ParsedFilter<Fields>, context: FilterCompileContext): SQL;
  /** Validate a raw Filter and compile it against a JSONB document. */
  function compile(filter: unknown, document: SQLWrapper): SQL;
  function compile(filter: unknown, target: FilterCompileContext | SQLWrapper): SQL {
    const raw = isSQLWrapper(target);
    const context = raw ? { document: target } : target;
    const expression = (raw ? parse(filter) : filter) as FilterExpression;
    return compileFilter(expression, scope, context);
  }

  return { filterSchema, parsedFilterSchema, parse, compile };
}
