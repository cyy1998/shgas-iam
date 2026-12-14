import {
  createFilterEngine,
  type FilterForShape,
  type ParsedFilter,
  searchStructureFromSchema,
} from "@backend/documents/filter-engine";
import { UserDocumentQueryableSchema } from "@iam/contracts-core";

export const userDocumentStructure = searchStructureFromSchema(UserDocumentQueryableSchema);
const engine = createFilterEngine(userDocumentStructure);
type UserFilterFields = typeof userDocumentStructure.fields;
export type UserDocumentFilter = FilterForShape<UserFilterFields>;
export type ParsedUserDocumentFilter = ParsedFilter<UserFilterFields>;
export const UserDocumentFilterSchema = engine.filterSchema;
export const UserDocumentParsedFilterSchema = engine.parsedFilterSchema;
export const parseUserDocumentFilter = engine.parse;
export const userDocumentFilterScope = engine.scope;
