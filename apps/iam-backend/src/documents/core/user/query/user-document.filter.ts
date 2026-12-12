import {
  type FilterCondition,
  type FilterExpression,
  type FilterForShape,
  type ParsedFilter,
  type SearchFactShape,
  searchStructureFromSchema,
} from "@backend/documents/filter-engine";
import {
  createSqlFilterEngine,
  type FilterPathHooks,
  jsonbPathEqualsAny,
  textArray,
} from "@backend/documents/filter-engine/sql";
import { userDocuments as table } from "@backend/platform/db/schema/public";
import { UserDocumentQueryableSchema } from "@iam/contracts-core";
import { type SQLWrapper, sql } from "drizzle-orm";
import { clientRoleBucketKey, clientRoleIndexPrefix, globalRoleIndexKey } from "../document";
import { userScalarColumns } from "./user-document-search.projection";

const structure = searchStructureFromSchema(UserDocumentQueryableSchema);
const engine = createSqlFilterEngine(structure);
type UserFilterFields = typeof structure.fields;
export type UserDocumentFilter = FilterForShape<UserFilterFields>;
export type ParsedUserDocumentFilter = ParsedFilter<UserFilterFields>;
export const UserDocumentFilterSchema = engine.filterSchema;
export const UserDocumentParsedFilterSchema = engine.parsedFilterSchema;
export const parseUserDocumentFilter = engine.parse;

const canonicalUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;

function scalarCondition(column: SQLWrapper, nullable: boolean): FilterPathHooks {
  return {
    compileCondition(condition) {
      const guard = nullable ? sql`${column} IS NOT NULL AND ` : sql.empty();
      if (condition.op === "eq") return sql`${guard}${column} = ${condition.value}`;
      if (condition.op !== "in") return undefined;
      const values =
        typeof condition.value[0] === "number"
          ? sql`ARRAY[${sql.join(
              condition.value.map((value) => sql`${value}::integer`),
              sql`, `,
            )}]`
          : textArray(condition.value as string[]);
      return sql`${guard}${column} = ANY(${values})`;
    },
  };
}

function uuidCondition(condition: FilterCondition) {
  const column = table.subjectIdentifier;
  if (condition.op === "eq") {
    return canonicalUuid.test(condition.value as string) ? sql`${column} = ${condition.value}::uuid` : sql`FALSE`;
  }
  if (condition.op !== "in") return undefined;
  const values = (condition.value as string[]).filter((value) => canonicalUuid.test(value));
  return values.length === 0
    ? sql`FALSE`
    : sql`${column} = ANY(ARRAY[${sql.join(
        values.map((value) => sql`${value}::uuid`),
        sql`, `,
      )}])`;
}

function employmentCandidates(
  fields: SearchFactShape,
  dslPath = "employments",
  jsonPath: readonly (string | null)[] = [null],
): Record<string, FilterPathHooks> {
  const hooks: Record<string, FilterPathHooks> = {};
  for (const [key, fact] of Object.entries(fields)) {
    const path = `${dslPath}.${key}`;
    if (fact.kind === "object" || fact.kind === "collection") {
      Object.assign(
        hooks,
        employmentCandidates(
          fact.fields,
          path,
          fact.kind === "collection" ? [...jsonPath, key, null] : [...jsonPath, key],
        ),
      );
    } else if (fact.kind === "scalar") {
      hooks[path] = {
        extractCandidate(condition) {
          if (condition.op === "eq" || condition.op === "in") {
            return [
              jsonbPathEqualsAny(
                table.publicEmployments,
                [...jsonPath, key],
                condition.op === "eq" ? [condition.value] : condition.value,
              ),
            ];
          }
        },
      };
    }
  }
  return hooks;
}

const basePaths: Record<string, FilterPathHooks> = {
  ...Object.fromEntries(
    Object.entries(userScalarColumns).map(([field, column]) => [
      field,
      scalarCondition(column, field === "mobile" || field === "wxId"),
    ]),
  ),
  ...employmentCandidates(structure.fields.employments.fields),
  subjectIdentifier: { compileCondition: uuidCondition },
  "employments.organization.path.code": {
    extractCandidate(condition) {
      if (condition.op === "eq") return [sql`${table.orgPathCodes} @> ${textArray([condition.value as string])}`];
      if (condition.op === "in") return [sql`${table.orgPathCodes} && ${textArray(condition.value as string[])}`];
    },
  },
};

function hasEmploymentRoleCondition(filter: FilterExpression): boolean {
  if ("and" in filter) return filter.and.some(hasEmploymentRoleCondition);
  if ("or" in filter) return filter.or.some(hasEmploymentRoleCondition);
  if ("not" in filter) return hasEmploymentRoleCondition(filter.not);
  return "field" in filter && filter.field === "roles";
}

function isRoleOnly(filter: FilterExpression): boolean {
  if ("and" in filter) return filter.and.every(isRoleOnly);
  if ("or" in filter) return filter.or.every(isRoleOnly);
  if ("not" in filter) return isRoleOnly(filter.not);
  return "field" in filter && filter.field === "roles";
}

function roleCondition(condition: FilterCondition, alias: string | undefined) {
  if (condition.op !== "containsAny" && condition.op !== "containsAll") return undefined;
  if (alias === undefined) throw new Error("Employment role condition requires an employment slot");
  const slot = sql.identifier(alias);
  const roles = sql`(CASE WHEN jsonb_array_length(${slot}.global_roles) >= 0
    AND (${slot}.client_roles IS NULL OR jsonb_array_length(${slot}.client_roles) >= 0)
    THEN COALESCE(${slot}.client_roles, '[]'::jsonb) || ${slot}.global_roles END)`;
  const operator = condition.op === "containsAll" ? sql`?&` : sql`?|`;
  return sql`COALESCE(${roles} ${operator} ${textArray(condition.value as string[])}, FALSE)`;
}

export function compileParsedUserDocumentFilter(
  filter: ParsedUserDocumentFilter,
  clientCode: string,
  { includeCandidates = true } = {},
) {
  const clientKey = clientRoleBucketKey(clientCode);
  const clientPrefix = clientRoleIndexPrefix(clientCode);
  let needsSlots = false;
  const paths: Record<string, FilterPathHooks> = {
    ...Object.fromEntries(
      Object.entries(basePaths).map(([field, hooks]) => [
        field,
        hooks.compileCondition === undefined
          ? hooks
          : {
              ...hooks,
              extractCandidate(condition: FilterCondition) {
                // Root scalar clauses remain indexable when exact evaluation shares a correlated role CTE.
                const candidate = needsSlots ? hooks.compileCondition?.(condition, {}) : undefined;
                return candidate === undefined ? undefined : [candidate];
              },
            },
      ]),
    ),
    employments: {
      compileExists({ alias, where, compileWhere }) {
        const slot = sql.identifier(alias);
        if (!hasEmploymentRoleCondition(where)) {
          return sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${table.publicEmployments}) AS ${slot}(value)
            WHERE ${compileWhere(sql`${slot}.value`)})`;
        }
        needsSlots = true;
        const roleOnly = isRoleOnly(where);
        const globalSlots = sql`CASE
          WHEN user_role_slots.client IS NULL
            OR jsonb_array_length(user_role_slots.client) = jsonb_array_length(user_role_slots.global)
          THEN user_role_slots.global ELSE 'null'::jsonb END`;
        const publicValues = roleOnly ? sql.empty() : sql`jsonb_array_elements(${table.publicEmployments}), `;
        const publicColumn = roleOnly ? sql.empty() : sql`value, `;
        return sql`EXISTS (
          SELECT 1 FROM ROWS FROM (
            ${publicValues}jsonb_array_elements(${globalSlots}), jsonb_array_elements(user_role_slots.client)
          ) AS ${slot}(${publicColumn}global_roles, client_roles)
          WHERE ${compileWhere(roleOnly ? undefined : sql`${slot}.value`)}
        )`;
      },
    },
    "employments.roles": {
      compileCondition(condition, scope) {
        return roleCondition(condition, scope.alias);
      },
      extractCandidate(condition) {
        if (condition.op !== "containsAny" && condition.op !== "containsAll") return undefined;
        const keysFor = (role: string) => [clientPrefix + role, globalRoleIndexKey(role)];
        const values = condition.value as string[];
        return condition.op === "containsAny"
          ? [sql`${table.roleKeys} && ${textArray(values.flatMap(keysFor))}`]
          : values.map((role) => sql`${table.roleKeys} && ${textArray(keysFor(role))}`);
      },
    },
  };
  return engine.compile(filter, {
    paths,
    includeCandidates,
    wrapExact(predicate) {
      if (!needsSlots) return predicate;
      // Materialize one pair per document, shared by every employment predicate on that row.
      return sql`EXISTS (
        WITH user_role_slots AS MATERIALIZED (
          SELECT ${table.employmentRoles}->'global' AS global,
            ${table.employmentRoles}->'clients'->(${clientKey}::text) AS client
        )
        SELECT 1 FROM user_role_slots WHERE ${predicate}
      )`;
    },
  });
}
