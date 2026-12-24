import type { z } from "zod";
import type { SearchFactShape, SearchScalarArrayFact, SearchScalarFact } from "./structure";

export type FilterScalarValue = string | number | boolean;

const operatorsByKind = {
  scalar: ["eq", "in"],
  "scalar-array": ["containsAny", "containsAll"],
} as const;

export const FILTER_OPERATORS = [...operatorsByKind.scalar, ...operatorsByKind["scalar-array"]] as const;

export type FilterCondition = { readonly field: string } & (
  | { readonly op: "eq"; readonly value: FilterScalarValue }
  | { readonly op: "in" | "containsAny" | "containsAll"; readonly value: readonly FilterScalarValue[] }
);

export type FilterExpression =
  | FilterCondition
  | { readonly and: readonly FilterExpression[] }
  | { readonly or: readonly FilterExpression[] }
  | { readonly not: FilterExpression }
  | { readonly exists: { readonly path: string; readonly where: FilterExpression } };

type SearchPath<Prefix extends string, Field extends string> = Prefix extends "" ? Field : `${Prefix}.${Field}`;

type ConditionsForShape<Shape extends SearchFactShape, Prefix extends string = ""> = {
  [Field in keyof Shape & string]: Shape[Field] extends SearchScalarFact<z.ZodType, infer ValueSchema>
    ?
        | {
            field: SearchPath<Prefix, Field>;
            op: "eq";
            value: z.infer<ValueSchema>;
          }
        | {
            field: SearchPath<Prefix, Field>;
            op: "in";
            value: z.infer<ValueSchema>[];
          }
    : Shape[Field] extends SearchScalarArrayFact<z.ZodType, infer ItemValueSchema>
      ? {
          field: SearchPath<Prefix, Field>;
          op: "containsAny" | "containsAll";
          value: z.infer<ItemValueSchema>[];
        }
      : Shape[Field] extends { kind: "object"; fields: infer Fields extends SearchFactShape }
        ? ConditionsForShape<Fields, SearchPath<Prefix, Field>>
        : never;
}[keyof Shape & string];

type ExistsForShape<Shape extends SearchFactShape, Prefix extends string = ""> = {
  [Field in keyof Shape & string]: Shape[Field] extends {
    kind: "collection";
    fields: infer Fields extends SearchFactShape;
  }
    ? {
        exists: {
          path: SearchPath<Prefix, Field>;
          where: FilterForShape<Fields>;
        };
      }
    : Shape[Field] extends { kind: "object"; fields: infer Fields extends SearchFactShape }
      ? ExistsForShape<Fields, SearchPath<Prefix, Field>>
      : never;
}[keyof Shape & string];

export type FilterForShape<Shape extends SearchFactShape> =
  | ConditionsForShape<Shape>
  | ExistsForShape<Shape>
  | { and: FilterForShape<Shape>[] }
  | { or: FilterForShape<Shape>[] }
  | { not: FilterForShape<Shape> };

interface ComparablePath {
  readonly segments: string[];
  readonly fact: SearchScalarFact | SearchScalarArrayFact;
  readonly operators: readonly FilterCondition["op"][];
}

interface CollectionPath {
  readonly segments: string[];
  readonly scope: SearchScope;
}

export interface SearchScope {
  readonly comparableByPath: ReadonlyMap<string, ComparablePath>;
  readonly collectionByPath: ReadonlyMap<string, CollectionPath>;
}

export function buildSearchScope(fields: SearchFactShape): SearchScope {
  const comparableByPath = new Map<string, ComparablePath>();
  const collectionByPath = new Map<string, CollectionPath>();

  function visit(shape: SearchFactShape, prefix: string[]) {
    for (const [field, fact] of Object.entries(shape)) {
      const segments = [...prefix, field];
      if (fact.kind === "scalar" || fact.kind === "scalar-array") {
        comparableByPath.set(segments.join("."), { segments, fact, operators: operatorsByKind[fact.kind] });
        continue;
      }
      if (fact.kind === "object") {
        visit(fact.fields, segments);
        continue;
      }
      collectionByPath.set(segments.join("."), {
        segments,
        scope: buildSearchScope(fact.fields),
      });
    }
  }

  visit(fields, []);
  return { comparableByPath, collectionByPath };
}
