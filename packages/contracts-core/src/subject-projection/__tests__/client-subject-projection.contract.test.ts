import { expect, test } from "bun:test";
import { OrganizationResponsibilityTypeCode, OrganizationType } from "@iam/contracts-core";
import {
  createPermittedClientSubjectProjectionService,
  InvalidSubjectClaimSelectionError,
  parseSubjectClaimSelection,
  type ResolveClientSubjectInput,
  SUBJECT_CLAIM_CATALOG,
  type SubjectFactsEmployment,
  type SubjectFactsSnapshot,
  SubjectProjectionNotReadyError,
} from "@iam/contracts-core/subject-projection";

async function rejectionOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected projection to reject");
}

const subjectIdentifier = "00000000-0000-4000-8000-000000000001";
const root = { level: 1, distanceToTarget: 1, code: "root", name: "总部", type: OrganizationType.Company };

function organization(code: string, name: string) {
  const reference = { code, name, type: OrganizationType.Department };
  return { ...reference, path: [root, { ...reference, level: 2, distanceToTarget: 0 }] };
}

function factsEmployment(suffix: string, name: string, isPrimary = false) {
  return {
    isPrimary,
    organization: organization(`org-${suffix}`, `${name}部门`),
    position: { code: `position-${suffix}`, name: `${name}岗位` },
  };
}

function facts(
  employments: readonly SubjectFactsEmployment[] = [],
  profile: Partial<SubjectFactsSnapshot["profile"]> = {},
): SubjectFactsSnapshot {
  return {
    subjectIdentifier,
    sourceVersion: "7",
    profile: { username: "zhangsan", name: "张三", phone: null, ...profile },
    employments,
  };
}

function published(employment: ReturnType<typeof factsEmployment>, overrides: Partial<SubjectFactsEmployment> = {}) {
  return { ...employment, responsibilities: [], clientRoles: {}, globalRoles: [], ...overrides };
}

const input = {
  subjectIdentifier,
  clientCode: "client-a",
  selection: { catalogVersion: 3, optionalClaims: [] },
} satisfies ResolveClientSubjectInput;

function projectionInput(
  ...optionalClaims: ResolveClientSubjectInput["selection"]["optionalClaims"]
): ResolveClientSubjectInput {
  return { ...input, selection: { catalogVersion: 3, optionalClaims } };
}

function resolver(read: () => Promise<SubjectFactsSnapshot | null>) {
  const permission = {};
  const service = createPermittedClientSubjectProjectionService({
    assertPermission(value: object, subject: string) {
      if (value !== permission || subject !== subjectIdentifier) throw new Error("Permission required");
    },
    subjectFacts: { read },
  });
  return (request: ResolveClientSubjectInput) => service.resolve(request, permission);
}

const optionalClaims = [
  "profile:username",
  "profile:name",
  "profile:phone",
  "profile:employments",
  "iam:authorization",
] as const;

test("publishes a closed V3 Catalog with only the Subject Identifier required", () => {
  expect(SUBJECT_CLAIM_CATALOG).toEqual({
    version: 3,
    claims: [
      { claim: "subjectIdentifier", group: "identity", required: true, wirePath: "subjectIdentifier" },
      { claim: "profile:username", group: "profile", required: false, wirePath: "profile.username" },
      { claim: "profile:name", group: "profile", required: false, wirePath: "profile.name" },
      { claim: "profile:phone", group: "profile", required: false, wirePath: "profile.phone" },
      { claim: "profile:employments", group: "profile", required: false, wirePath: "profile.employments" },
      { claim: "iam:authorization", group: "authorization", required: false, wirePath: "authorization" },
    ],
    requiredClaims: ["subjectIdentifier"],
    optionalClaims: [...optionalClaims],
  });
});

test.each([{ claims: ["profile:employments"] as const }, { claims: optionalClaims }])(
  "normalizes a Catalog V3 declaration with $claims",
  ({ claims }) => {
    const selection = parseSubjectClaimSelection({ catalogVersion: 3, claims: ["subjectIdentifier", ...claims] });
    expect(selection).toEqual({ catalogVersion: 3, optionalClaims: claims });
  },
);

test.each([
  { catalogVersion: 2, claims: ["subjectIdentifier"] },
  { catalogVersion: 99, claims: ["subjectIdentifier"] },
  { catalogVersion: 3, claims: ["profile:name"] },
  ...["profile:responsibilities", "profile:unknown", "username", "id", "$.profile.name", "favoriteColor"].map(
    (claim) => ({
      catalogVersion: 3,
      claims: ["subjectIdentifier", claim],
    }),
  ),
  { catalogVersion: 3, claims: ["subjectIdentifier", "profile:name", "profile:name"] },
])("rejects unsupported or ambiguous declaration $catalogVersion $claims", (declaration) => {
  expect(() => parseSubjectClaimSelection(declaration)).toThrow(InvalidSubjectClaimSelectionError);
});

test.each([
  { catalogVersion: 2, optionalClaims: [] },
  { catalogVersion: 99, optionalClaims: [] },
  { catalogVersion: 3, optionalClaims: ["profile:unknown"] },
  { catalogVersion: 3, optionalClaims: ["profile:name", "profile:name"] },
  { catalogVersion: 3, optionalClaims: ["subjectIdentifier"] },
])("rejects untyped selection $catalogVersion $optionalClaims before reading facts", async (selection) => {
  const resolve = resolver(async () => {
    throw new Error("Facts must not be read");
  });
  const error = await rejectionOf(Reflect.apply(resolve, undefined, [{ ...input, selection }]));
  expect(error).toBeInstanceOf(InvalidSubjectClaimSelectionError);
});

test("resolves the mandatory identifier without reading Subject Facts", async () => {
  const resolve = resolver(async () => {
    throw new Error("Facts must not be read");
  });
  expect(await resolve(input)).toEqual({ subjectIdentifier });
});

test("projects opted-in user attributes with an identity-only selection", async () => {
  const customAttributes = { office: "east", remote: false, floor: 0 };
  const resolve = resolver(async () => facts([], { customAttributes }));
  expect(await resolve({ ...input, includeCustomAttributes: true })).toEqual({ subjectIdentifier, customAttributes });
});

test("returns only selected scalar profile claims, including nullable phone", async () => {
  const resolve = resolver(async () => facts());
  expect(await resolve(projectionInput("profile:username"))).toEqual({ subjectIdentifier, username: "zhangsan" });
  expect(await resolve(projectionInput("profile:name", "profile:phone"))).toEqual({
    subjectIdentifier,
    name: "张三",
    phone: null,
  });
});

test("sorts primary employment first and strips fields outside the profile contract", async () => {
  const a = factsEmployment("a", "甲");
  const b = factsEmployment("b", "乙");
  const primary = factsEmployment("z", "主任职", true);
  const extraEmployment = {
    ...published(b),
    id: 102,
    status: 1,
    isDelete: false,
    position: { ...b.position, description: "private position fact" },
  };
  const snapshot = {
    ...facts([extraEmployment, published(primary), published(a)], { phone: "13800000000" }),
    futureLegacyDetailField: "private",
    wxId: "private",
    userType: "private",
    userStatus: 1,
    orderNum: 1,
    description: "private",
    isDelete: false,
    createTime: "private",
    updateTime: "private",
    externalSessionId: "private",
  };
  const resolve = resolver(async () => snapshot);
  expect(await resolve(projectionInput("profile:employments"))).toEqual({
    subjectIdentifier,
    employments: [primary, a, b].map((employment) => ({ ...employment, responsibilities: [] })),
  });
});

test("discloses canonical responsibilities and nested attributes only in selected profiles", async () => {
  const primary = factsEmployment("a", "甲", true);
  const secondary = factsEmployment("b", "乙");
  const responsibility = {
    type: { code: OrganizationResponsibilityTypeCode.Head, name: "负责人" },
    targetOrganization: organization("target-a", "目标甲"),
  };
  const organizationAttributes = { division: "east" };
  const positionAttributes = { grade: 0 };
  const targetAttributes = { remote: false };
  const resolve = resolver(async () =>
    facts([
      published(primary, {
        organization: { ...primary.organization, customAttributes: organizationAttributes },
        position: { ...primary.position, customAttributes: positionAttributes },
        responsibilities: [
          {
            ...responsibility,
            targetOrganization: { ...responsibility.targetOrganization, customAttributes: targetAttributes },
          },
        ],
        clientRoles: { "c:client-a": ["admin"] },
      }),
      published(secondary),
    ]),
  );

  const request = projectionInput("profile:employments", "iam:authorization");
  const standard = await resolve(request);
  expect(standard).toEqual({
    subjectIdentifier,
    employments: [
      { ...primary, responsibilities: [responsibility] },
      { ...secondary, responsibilities: [] },
    ],
    authorization: {
      employments: [
        { ...primary, roles: ["admin"] },
        { ...secondary, roles: [] },
      ],
      roles: ["admin"],
    },
  });
  const enriched = await resolve({ ...request, includeCustomAttributes: true });
  expect(enriched.employments).toEqual([
    {
      ...primary,
      organization: { ...primary.organization, customAttributes: organizationAttributes },
      position: { ...primary.position, customAttributes: positionAttributes },
      responsibilities: [
        {
          ...responsibility,
          targetOrganization: { ...responsibility.targetOrganization, customAttributes: targetAttributes },
        },
      ],
    },
    { ...secondary, responsibilities: [] },
  ]);
  expect(enriched.authorization).toEqual(standard.authorization);
  const authorizationOnly = await resolve(projectionInput("iam:authorization"));
  expect(authorizationOnly).toEqual({ subjectIdentifier, authorization: standard.authorization });
});

test("crops authorization to each client and retains employments without roles", async () => {
  const primary = factsEmployment("z", "主任职", true);
  const secondary = factsEmployment("a", "甲");
  const resolve = resolver(async () =>
    facts([
      published(secondary, { clientRoles: { "c:client-b": ["operator"] } }),
      published(primary, { clientRoles: { "c:client-a": ["viewer", "admin", "viewer"], "c:client-b": ["auditor"] } }),
    ]),
  );
  const request = projectionInput("iam:authorization");

  const [clientA, clientB] = await Promise.all([resolve(request), resolve({ ...request, clientCode: "client-b" })]);
  expect([clientA, clientB]).toEqual([
    {
      subjectIdentifier,
      authorization: {
        employments: [
          { ...primary, roles: ["admin", "viewer"] },
          { ...secondary, roles: [] },
        ],
        roles: ["admin", "viewer"],
      },
    },
    {
      subjectIdentifier,
      authorization: {
        employments: [
          { ...primary, roles: ["auditor"] },
          { ...secondary, roles: ["operator"] },
        ],
        roles: ["auditor", "operator"],
      },
    },
  ]);
});

test("discloses own prefixed Client roles and deduplicates Global Roles", async () => {
  const employment = factsEmployment("a", "甲", true);
  const clientRoles = { "c:__proto__": ["viewer", "admin", "viewer", "global:auditor"], "c:other": ["private"] };
  const globalRoles = ["global:auditor", "global:auditor"];
  const request = { ...projectionInput("iam:authorization"), clientCode: "__proto__" };
  const own = resolver(async () => facts([published(employment, { clientRoles, globalRoles })]));
  const inherited = resolver(async () =>
    facts([published(employment, { clientRoles: Object.create(clientRoles), globalRoles })]),
  );

  expect((await own(request)).authorization?.roles).toEqual(["admin", "global:auditor", "viewer"]);
  expect((await inherited(request)).authorization?.roles).toEqual(["global:auditor"]);
});

test("assembles each projection from the facts published for that call", async () => {
  const employment = factsEmployment("a", "甲", true);
  let current = {
    ...facts([published(employment, { clientRoles: { "c:client-a": ["old-role"] } })], { name: "旧姓名" }),
    sourceVersion: "12",
  };
  const resolve = resolver(async () => current);
  const request = projectionInput("profile:name", "iam:authorization");

  expect(await resolve(request)).toMatchObject({ name: "旧姓名", authorization: { roles: ["old-role"] } });
  current = {
    ...facts([published(employment, { clientRoles: { "c:client-a": ["new-role"] } })], { name: "新姓名" }),
    sourceVersion: "13",
  };
  expect(await resolve(request)).toEqual({
    subjectIdentifier,
    name: "新姓名",
    authorization: { employments: [{ ...employment, roles: ["new-role"] }], roles: ["new-role"] },
  });
});

test("requires proof before selection validation, facts or identity-only delivery", async () => {
  const permission = {};
  const denied = new Error("Permission required");
  const service = createPermittedClientSubjectProjectionService({
    assertPermission(value: object, subject: string) {
      if (value !== permission || subject !== subjectIdentifier) throw denied;
    },
    subjectFacts: {
      async read() {
        throw new Error("Facts must not be read");
      },
    },
  });

  for (const candidate of [input, { ...input, selection: { catalogVersion: 99, optionalClaims: [] } }]) {
    expect(await rejectionOf(Reflect.apply(service.resolve, undefined, [candidate]))).toBe(denied);
  }
  expect(await rejectionOf(service.resolve(projectionInput("profile:name"), {}))).toBe(denied);
  expect(await rejectionOf(service.resolve({ ...input, subjectIdentifier: "other" }, permission))).toBe(denied);
  expect(await service.resolve(input, permission)).toEqual({ subjectIdentifier });
});

test.each([null, "other"])("rejects absent or mismatched facts (%s) after permission", async (subject) => {
  const calls: string[] = [];
  const service = createPermittedClientSubjectProjectionService({
    assertPermission() {
      calls.push("permission");
    },
    subjectFacts: {
      async read() {
        calls.push("facts");
        return subject === null ? null : { ...facts(), subjectIdentifier: subject };
      },
    },
  });
  const failure = await rejectionOf(service.resolve(projectionInput("iam:authorization"), {}));
  expect(failure).toBeInstanceOf(SubjectProjectionNotReadyError);
  expect(calls).toEqual(["permission", "facts"]);
});
