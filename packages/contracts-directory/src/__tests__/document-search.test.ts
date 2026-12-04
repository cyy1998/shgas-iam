import { expect, test } from "bun:test";
import {
  OrganizationDocumentSchema,
  OrganizationResponsibilityTypeCode,
  OrganizationStatus,
  OrganizationType,
  UserDocumentSchema,
  UserStatus,
  UserType,
} from "@iam/contracts-core";
import { z } from "zod";
import {
  createDocumentSelection,
  createDocumentSorting,
  DocumentPaginationSchema,
  organizationDocumentSelection,
  resolveDocumentPagination,
  userDocumentSelection,
} from "../index";

const organization = OrganizationDocumentSchema.parse({
  code: "DEPT",
  name: "Department",
  type: OrganizationType.Department,
  level: 2,
  status: OrganizationStatus.Enable,
  isVirtual: false,
  isEntity: false,
  path: [
    { code: "ROOT", name: "Root", type: OrganizationType.Company, level: 1, distanceToTarget: 1 },
    { code: "DEPT", name: "Department", type: OrganizationType.Department, level: 2, distanceToTarget: 0 },
  ],
  customAttributes: { enabled: false, count: 0, tags: [] },
});

const user = UserDocumentSchema.parse({
  subjectIdentifier: "11111111-1111-4111-8111-111111111111",
  username: "alice",
  name: "Alice",
  mobile: null,
  wxId: null,
  userType: UserType.Formal,
  status: UserStatus.Enable,
  employments: [
    {
      isPrimary: false,
      organization,
      position: { code: "EDITOR", name: "Editor", customAttributes: { tags: [] } },
      responsibilities: [
        { type: { code: OrganizationResponsibilityTypeCode.Head, name: "负责人" }, targetOrganization: organization },
      ],
      roles: ["app:editor", "global:auditor"],
    },
  ],
});

test("pagination normalizes only the enabled mode and rejects unsafe control combinations", () => {
  expect(resolveDocumentPagination(DocumentPaginationSchema.parse({}))).toBeUndefined();
  expect(resolveDocumentPagination(DocumentPaginationSchema.parse({ paginate: true }))).toEqual({
    page: 1,
    pageSize: 50,
    offset: 0,
  });
  expect(resolveDocumentPagination(DocumentPaginationSchema.parse({ paginate: true, page: 3, pageSize: 500 }))).toEqual(
    { page: 3, pageSize: 500, offset: 1000 },
  );
  expect(
    DocumentPaginationSchema.safeParse({ paginate: true, page: Number.MAX_SAFE_INTEGER, pageSize: 1 }).success,
  ).toBe(true);
  for (const controls of [
    { page: 1 },
    { paginate: false, pageSize: 50 },
    { paginate: "true" },
    { paginate: true, page: Number.MAX_SAFE_INTEGER, pageSize: 2 },
    { paginate: true, page: Number.MAX_SAFE_INTEGER + 1, pageSize: 1 },
    { paginate: true, pageSize: 501 },
    { paginate: true, page: 1.5 },
  ])
    expect(DocumentPaginationSchema.safeParse(controls).success).toBe(false);
  const extended = DocumentPaginationSchema.safeExtend({ filter: z.string().optional() });
  expect(extended.safeParse({ filter: "example", page: 1 }).success).toBe(false);
  expect(
    extended.safeParse({ filter: "example", paginate: true, page: Number.MAX_SAFE_INTEGER, pageSize: 2 }).success,
  ).toBe(false);
});

test("selection counts distinct public paths before parent overlap normalization", () => {
  const schema = z.object({
    group: z.object(Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`field${i}`, z.string()]))),
  });
  const selection = createDocumentSelection(schema, ["group"]);
  const paths = Array.from({ length: 64 }, (_, i) => `group.field${i}`);
  expect(selection.selectSchema.safeParse(paths).success).toBe(true);
  expect(selection.compileSelection(paths).fields.get("group")).toMatchObject({ whole: false });

  const tooMany = [...paths, "group"];
  const rejected = selection.selectSchema.safeParse(tooMany);
  if (rejected.success) throw new Error("Expected the selection schema to enforce its path limit");
  expect(() => selection.compileSelection(tooMany)).toThrow(rejected.error.message);

  const duplicates = Array.from({ length: 128 }, () => "group");
  expect(selection.selectSchema.safeParse(duplicates).success).toBe(true);
  expect([...selection.compileSelection(duplicates).fields]).toEqual([["group", { whole: true }]]);
});

test("compiled selections reject the same invalid public paths as their select schemas", () => {
  for (const [selection, paths] of [
    [userDocumentSelection, ["employments.responsibilities.targetOrganization.customAttributes"]],
    [organizationDocumentSelection, ["path.privateField"]],
    [organizationDocumentSelection, []],
  ] as const) {
    const rejected = selection.selectSchema.safeParse(paths);
    if (rejected.success) throw new Error("Expected the selection schema to reject the requested paths");
    expect(() => selection.compileSelection(paths)).toThrow(rejected.error.message);
  }
});

test("default selection plans expose only public root scalar fields", () => {
  const user = userDocumentSelection.compileSelection();
  expect([...user.fields.keys()]).toEqual(["subjectIdentifier", "username"]);
  expect(
    user.project({ subjectIdentifier: "11111111-1111-4111-8111-111111111111", username: "alice", employments: [] }),
  ).toEqual({ subjectIdentifier: "11111111-1111-4111-8111-111111111111", username: "alice" });

  const organization = organizationDocumentSelection.compileSelection();
  expect([...organization.fields.keys()]).toEqual(["code", "name"]);
  expect(organization.project({ code: "DEPT", name: "Department", customAttributes: { count: 0 } })).toEqual({
    code: "DEPT",
    name: "Department",
  });
});

test("a roles-only selection plan needs no other public employment fields", () => {
  const plan = userDocumentSelection.compileSelection(["employments.roles"]);
  expect([...plan.fields]).toEqual([["employments", { whole: false, fields: new Map([["roles", { whole: true }]]) }]]);
  expect(plan.project({ employments: [{ roles: ["app:editor"], isPrimary: true }, { roles: [] }] })).toEqual({
    employments: [{ roles: ["app:editor"] }, { roles: [] }],
  });
});

test("selection omits absent custom attributes and preserves falsy attribute values", () => {
  const plan = userDocumentSelection.compileSelection(["customAttributes"]);
  const customAttributes = { enabled: false, count: 0, tags: [] };
  expect(plan.project({})).toEqual({});
  expect(Object.hasOwn(plan.project({ customAttributes: undefined }), "customAttributes")).toBe(false);
  expect(plan.project({ customAttributes }).customAttributes).toBe(customAttributes);
  expect(plan.project({ customAttributes })).toEqual({ customAttributes: { enabled: false, count: 0, tags: [] } });

  expect(Object.hasOwn(userDocumentSelection.select(user, ["customAttributes"]), "customAttributes")).toBe(false);
});

test("a whole employment selection absorbs descendants in either order and retains the complete array", () => {
  for (const paths of [
    ["employments"],
    ["employments", "employments.organization.code"],
    ["employments.roles", "employments.organization.code", "employments"],
  ]) {
    const plan = userDocumentSelection.compileSelection(paths);
    expect([...plan.fields]).toEqual([["employments", { whole: true }]]);
    expect(plan.project(user).employments).toBe(user.employments);
    expect(plan.project(user)).toEqual(userDocumentSelection.select(user, paths));
  }
});

test("partial employment selections reuse each selected whole public subtree", () => {
  const plan = userDocumentSelection.compileSelection([
    "employments.organization.path.code",
    "employments.organization",
    "employments.position",
    "employments.responsibilities",
  ]);
  const projected = plan.project(user).employments?.[0];
  const source = user.employments[0];
  expect(projected).toEqual({
    organization: source.organization,
    position: source.position,
    responsibilities: source.responsibilities,
  });
  expect(projected?.organization).toBe(source.organization);
  expect(projected?.position).toBe(source.position);
  expect(projected?.responsibilities).toBe(source.responsibilities);
});

test("partial projection traverses only selected own public fields", () => {
  const plan = userDocumentSelection.compileSelection([
    "employments.roles",
    "employments.responsibilities.targetOrganization.path.code",
  ]);
  const employment = user.employments[0];
  const input = {
    employments: [
      Object.setPrototypeOf(
        { responsibilities: employment.responsibilities, privateField: "hidden" },
        { roles: ["inherited"] },
      ),
    ],
  };
  expect(plan.project(input)).toEqual({
    employments: [{ responsibilities: [{ targetOrganization: { path: [{ code: "ROOT" }, { code: "DEPT" }] } }] }],
  });
});

test("partial projection rejects an employment array entry supplied only by its prototype", () => {
  const plan = userDocumentSelection.compileSelection(["employments.roles"]);
  const employments = new Array<{ roles: string[] }>(1);
  Object.setPrototypeOf(employments, Object.assign(Object.create(Array.prototype), { 0: { roles: ["inherited"] } }));

  expect(() => plan.project({ employments })).toThrow();
});

test("organization projection reuses whole paths and attributes and trims partial paths", () => {
  const whole = organizationDocumentSelection.compileSelection(["path.code", "path", "customAttributes"]);
  const projected = whole.project(organization);
  expect(projected.path).toBe(organization.path);
  expect(projected.customAttributes).toBe(organization.customAttributes);

  const partial = organizationDocumentSelection.compileSelection(["isVirtual", "path.code"]);
  expect(partial.project(organization)).toEqual({
    path: [{ code: "ROOT" }, { code: "DEPT" }],
    isVirtual: false,
  });
});

test("compiled and legacy selections agree on valid public documents", () => {
  for (const paths of [
    undefined,
    ["username"],
    ["mobile", "wxId"],
    Object.keys(user),
    ["employments.responsibilities.targetOrganization.path.code"],
  ]) {
    const plan = userDocumentSelection.compileSelection(paths);
    for (const document of [user, { ...user, employments: [] }]) {
      expect(plan.project(document)).toEqual(userDocumentSelection.select(document, paths));
    }
  }
  expect(userDocumentSelection.compileSelection(["mobile", "wxId"]).project(user)).toEqual({
    mobile: null,
    wxId: null,
  });
  expect(userDocumentSelection.compileSelection(["employments.roles"]).project({ employments: [] })).toEqual({
    employments: [],
  });

  for (const paths of [
    undefined,
    ["status"],
    Object.keys(organization),
    ["path.distanceToTarget"],
    ["path", "path.code"],
  ]) {
    expect(organizationDocumentSelection.compileSelection(paths).project(organization)).toEqual(
      organizationDocumentSelection.select(organization, paths),
    );
  }
});

test("legacy select still strips unrecognized keys from whole selected subtrees", () => {
  const [employment] = user.employments;
  const input = {
    ...user,
    employments: [{ ...employment, organization: { ...employment.organization, privateField: "hidden" } }],
  };
  expect(userDocumentSelection.select(input, ["employments"])).toEqual({ employments: [employment] });
});

test("sorting derives root scalar fields and wire types from the public schema", () => {
  enum NumericEnum {
    Two = 2,
    Ten = 10,
  }
  const sorting = createDocumentSorting(
    z.object({
      number: z.number(),
      numericEnum: z.enum(NumericEnum),
      stringEnum: z.enum(["A", "b"]),
      nullable: z.string().nullable(),
      bool: z.boolean(),
      object: z.object({ nested: z.string() }),
      array: z.array(z.string()),
    }),
  );
  expect(
    sorting.parse([
      { field: "numericEnum", direction: "asc" },
      { field: "nullable", direction: "desc" },
      { field: "bool", direction: "asc" },
    ]),
  ).toEqual([
    { field: "numericEnum", direction: "asc", type: "number" },
    { field: "nullable", direction: "desc", type: "string" },
    { field: "bool", direction: "asc", type: "boolean" },
  ]);
  expect(
    sorting.parse([
      { field: "number", direction: "desc" },
      { field: "stringEnum", direction: "asc" },
    ]),
  ).toEqual([
    { field: "number", direction: "desc", type: "number" },
    { field: "stringEnum", direction: "asc", type: "string" },
  ]);
  for (const field of ["object", "array", "object.nested", "private"]) {
    expect(sorting.sortSchema.safeParse([{ field, direction: "asc" }]).success).toBe(false);
  }
});
