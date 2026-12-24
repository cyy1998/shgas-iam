import { UserDocumentQueryableSchema } from "../document";
import type { FilterForShape } from "./filter-ast";
import { createFilterEngine, type ParsedFilter } from "./filter-engine";
import { searchStructureFromSchema } from "./schema-structure";

export const userDocumentStructure = searchStructureFromSchema(UserDocumentQueryableSchema);
const engine = createFilterEngine(userDocumentStructure);
type UserFilterFields = typeof userDocumentStructure.fields;
export type UserDocumentFilter = FilterForShape<UserFilterFields>;
export type ParsedUserDocumentFilter = ParsedFilter<UserFilterFields>;
export const UserDocumentFilterSchema = engine.filterSchema;
export const UserDocumentParsedFilterSchema = engine.parsedFilterSchema;
export const parseUserDocumentFilter = engine.parse;
export const userDocumentFilterScope = engine.scope;
