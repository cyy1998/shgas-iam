import {
  OrganizationDocumentQueryableSchema,
  OrganizationDocumentSchema,
  UserDocumentQueryableSchema,
  UserDocumentSchema,
} from "@iam/contracts-core";
import { z } from "zod";

export const DOCUMENT_SELECT_PATH_LIMIT = 64;
export const DOCUMENT_SORT_FIELD_LIMIT = 3;
export const DOCUMENT_PAGE_SIZE_LIMIT = 500;

const positiveSafeInteger = z.number().int().positive();
export const DocumentPaginationSchema = z
  .object({
    paginate: z.boolean().default(false),
    page: positiveSafeInteger.optional().describe("开启分页时默认 1"),
    pageSize: positiveSafeInteger.max(DOCUMENT_PAGE_SIZE_LIMIT).optional().describe("开启分页时默认 50，最多 500"),
  })
  .strict()
  .superRefine((request, context) => {
    if (!request.paginate && (request.page !== undefined || request.pageSize !== undefined)) {
      context.addIssue({ code: "custom", message: "关闭分页时不能提供 page 或 pageSize" });
    }
    if (request.paginate && !Number.isSafeInteger(((request.page ?? 1) - 1) * (request.pageSize ?? 50))) {
      context.addIssue({ code: "custom", path: ["page"], message: "分页偏移量必须为安全整数" });
    }
  });

export interface DocumentPage {
  page: number;
  pageSize: number;
  offset: number;
}

/** Consume a request already validated by DocumentPaginationSchema or its safeExtend schema. */
export function resolveDocumentPagination(request: z.infer<typeof DocumentPaginationSchema>): DocumentPage | undefined {
  if (!request.paginate) return undefined;
  const page = request.page ?? 1;
  const pageSize = request.pageSize ?? 50;
  return { page, pageSize, offset: (page - 1) * pageSize };
}

/** Derive root scalar sort fields from the queryable public document shape. */
export function createDocumentSorting(schema: z.ZodObject) {
  const types = new Map<string, "string" | "number" | "boolean">();
  for (const [field, child] of Object.entries(schema.shape)) {
    let value: z.ZodType = child;
    if (value instanceof z.ZodNullable) value = requireSchema(value.unwrap());
    if (value instanceof z.ZodObject || value instanceof z.ZodArray) continue;
    if (value instanceof z.ZodNumber) types.set(field, "number");
    else if (value instanceof z.ZodBoolean) types.set(field, "boolean");
    else if (value.type === "string") types.set(field, "string");
    else if (value instanceof z.ZodEnum) {
      // Numeric TypeScript enums include reverse names; only accepted values define the wire type.
      const options = value.options.filter((option) => value.safeParse(option).success);
      if (options.every((option) => typeof option === "number")) types.set(field, "number");
      else if (options.every((option) => typeof option === "string")) types.set(field, "string");
      else throw new Error("Document sorting requires homogeneous scalar enums");
    } else throw new Error("Document sorting supports only root scalar fields");
  }
  const sortSchema = z
    .array(
      z
        .object({
          field: z.enum([...types.keys()]),
          direction: z.enum(["asc", "desc"]),
        })
        .strict(),
    )
    .min(1)
    .max(DOCUMENT_SORT_FIELD_LIMIT)
    .describe("按公开根级标量依次排序，最多三项；字符串固定字节序，空值始终最后，同值按内部 ID 升序");
  return {
    sortSchema,
    parse(sort: unknown) {
      return sortSchema.parse(sort).map((item) => {
        const type = types.get(item.field);
        if (type === undefined) throw new Error("Document sorting requires a public scalar type");
        return { ...item, type };
      });
    },
  };
}

export type DocumentSort = z.infer<ReturnType<typeof createDocumentSorting>["sortSchema"]>;
export const userDocumentSorting = createDocumentSorting(UserDocumentQueryableSchema);
export const organizationDocumentSorting = createDocumentSorting(OrganizationDocumentQueryableSchema);

export type SelectedDocument<Value> = Value extends readonly (infer Item)[]
  ? SelectedDocument<Item>[]
  : Value extends object
    ? { [Key in keyof Value]?: SelectedDocument<Value[Key]> }
    : Value;

export type DocumentSelectionFields = ReadonlyMap<string, DocumentSelectionField>;
export type DocumentSelectionField =
  | { readonly whole: true }
  | { readonly whole: false; readonly fields: DocumentSelectionFields };

export interface DocumentSelectionPlan<Document> {
  /** Normalized public field tree. Array children describe the fields selected on each item. */
  readonly fields: DocumentSelectionFields;
  /** Project a public document or just its selected fields. Whole subtrees must already be validated. */
  project(
    document: Document | SelectedDocument<Document>,
    options?: { readonly requireSelectedFields?: boolean },
  ): SelectedDocument<Document>;
}

/** Paths and output shapes follow the public document schema, including collection elements. */
export function createDocumentSelection<Schema extends z.ZodObject>(
  schema: Schema,
  defaultFields: readonly (keyof z.output<Schema> & string)[],
) {
  const paths: string[] = [];
  function visit(object: z.ZodObject, prefix = "") {
    for (const [field, child] of Object.entries(object.shape)) {
      const path = prefix ? `${prefix}.${field}` : field;
      paths.push(path);
      let value: z.ZodType = child;
      if (value instanceof z.ZodNullable) value = requireSchema(value.unwrap());
      if (value instanceof z.ZodArray) value = requireSchema(value.element);
      if (value instanceof z.ZodObject) visit(value, path);
    }
  }
  visit(schema);
  const selectSchema = z
    .array(z.enum(paths))
    .min(1)
    .refine(
      (selection) => new Set(selection).size <= DOCUMENT_SELECT_PATH_LIMIT,
      `最多选择 ${DOCUMENT_SELECT_PATH_LIMIT} 个不同字段路径`,
    )
    .describe(`公开字段路径；去重后最多 ${DOCUMENT_SELECT_PATH_LIMIT} 项，省略时返回 ${defaultFields.join("、")}`);
  const selectedDocumentSchema = selectedSchema(schema) as z.ZodType<SelectedDocument<z.output<Schema>>>;
  const parsedSelectSchema = selectSchema.brand<"DocumentSelection">();
  function compileParsedSelection(
    selection?: z.output<typeof parsedSelectSchema>,
  ): DocumentSelectionPlan<z.output<Schema>> {
    const fields = compileSelectionFields((selection ?? defaultFields).map((path) => path.split(".")));
    const projectObject = compileObjectProjection(schema, fields);
    return {
      fields,
      project(document, options) {
        return projectObject(document, options?.requireSelectedFields ?? false) as SelectedDocument<z.output<Schema>>;
      },
    };
  }

  function compileSelection(selection?: readonly string[]) {
    return compileParsedSelection(selection === undefined ? undefined : parsedSelectSchema.parse(selection));
  }

  return {
    selectSchema,
    parsedSelectSchema,
    selectedDocumentSchema,
    compileSelection,
    compileParsedSelection,
    select(document: z.output<Schema>, selection?: readonly string[]) {
      return selectedDocumentSchema.parse(compileSelection(selection).project(document));
    },
  };
}

function compileSelectionFields(paths: readonly string[][]): DocumentSelectionFields {
  const groups = new Map<string, string[][]>();
  for (const [field, ...rest] of paths) {
    if (field === undefined) continue;
    const children = groups.get(field) ?? [];
    children.push(rest);
    groups.set(field, children);
  }
  return new Map(
    Array.from(groups, ([field, children]) => [
      field,
      children.some((path) => path.length === 0)
        ? { whole: true }
        : { whole: false, fields: compileSelectionFields(children) },
    ]),
  );
}

function compileObjectProjection(schema: z.ZodObject, fields: DocumentSelectionFields) {
  const projections = Array.from(fields, ([field, selection]) => {
    const child = requireSchema(schema.shape[field]);
    return { field, optional: child instanceof z.ZodOptional, project: compileFieldProjection(child, selection) };
  });
  return (value: unknown, requireSelectedFields: boolean) => {
    const source = requireProjectionObject(value);
    const entries: [string, unknown][] = [];
    for (const { field, optional, project } of projections) {
      const fieldValue = Object.hasOwn(source, field) ? source[field] : undefined;
      if (fieldValue === undefined) {
        if (requireSelectedFields && !optional) throw new Error("Document selection is missing a required field");
        continue;
      }
      entries.push([field, project(fieldValue, requireSelectedFields)]);
    }
    return Object.fromEntries(entries);
  };
}

function compileFieldProjection(
  schema: z.ZodType,
  field: DocumentSelectionField,
): (value: unknown, requireSelectedFields: boolean) => unknown {
  if (schema instanceof z.ZodNullable) {
    const project = compileFieldProjection(requireSchema(schema.unwrap()), field);
    return (value, strict) => (value === null ? null : project(value, strict));
  }
  if (schema instanceof z.ZodOptional) {
    const project = compileFieldProjection(requireSchema(schema.unwrap()), field);
    return (value, strict) => (value === undefined ? undefined : project(value, strict));
  }
  if (schema instanceof z.ZodArray) {
    if (field.whole) return requireProjectionArray;
    const projectItem = compileFieldProjection(requireSchema(schema.element), field);
    return (value, strict) => {
      const source = requireProjectionArray(value);
      const result: unknown[] = [];
      for (let index = 0; index < source.length; index++) {
        if (!Object.hasOwn(source, index)) throw new Error("Document selection requires an own array item");
        result.push(projectItem(source[index], strict));
      }
      return result;
    };
  }
  if (!field.whole) {
    if (!(schema instanceof z.ZodObject)) throw new Error("Document selection requires an object schema");
    return compileObjectProjection(schema, field.fields);
  }
  if (schema instanceof z.ZodObject || schema instanceof z.ZodRecord) return requireProjectionObject;
  return (value) => {
    if (typeof value === "object") throw new Error("Document selection requires a scalar");
    return value;
  };
}

function requireProjectionObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Document selection requires an object");
  }
  return value as Record<string, unknown>;
}

function requireProjectionArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Document selection requires an array");
  return value;
}

function selectedSchema(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodObject) {
    return z.object(
      Object.fromEntries(Object.entries(schema.shape).map(([key, child]) => [key, selectedSchema(child).optional()])),
    );
  }
  if (schema instanceof z.ZodArray) return z.array(selectedSchema(requireSchema(schema.element)));
  if (schema instanceof z.ZodNullable) return selectedSchema(requireSchema(schema.unwrap())).nullable();
  return schema;
}

function requireSchema(value: unknown): z.ZodType {
  if (!(value instanceof z.ZodType)) throw new Error("Document selection requires Zod schemas");
  return value;
}

export const userDocumentSelection = createDocumentSelection(UserDocumentSchema, ["subjectIdentifier", "username"]);
export const organizationDocumentSelection = createDocumentSelection(OrganizationDocumentSchema, ["code", "name"]);

export function createDocumentSearchResultSchema<Item extends z.ZodType>(item: Item) {
  return z.object({
    items: z.array(item),
    total: z.number().int().nonnegative(),
    page: positiveSafeInteger.nullable(),
    pageSize: positiveSafeInteger.max(DOCUMENT_PAGE_SIZE_LIMIT).nullable(),
  });
}

export const UserDocumentSearchResultSchema = createDocumentSearchResultSchema(
  userDocumentSelection.selectedDocumentSchema,
);
export const OrganizationDocumentSearchResultSchema = createDocumentSearchResultSchema(
  organizationDocumentSelection.selectedDocumentSchema,
);
export type UserDocumentSearchResult = z.infer<typeof UserDocumentSearchResultSchema>;
export type OrganizationDocumentSearchResult = z.infer<typeof OrganizationDocumentSearchResultSchema>;
