import { expect, mock, test } from "bun:test";
import type { ResolveEffectiveRolesInput } from "@backend/directory/assignment-resolution/role-assignment";
import { createDrizzle } from "@backend/platform/db";
import postgres from "postgres";
import { createHrAdministrationScopeResolver } from "../internal/hr-administration-scope.resolver";

type ScopeRow =
  | { kind: "root"; carrierOrganizationId: number; organizationId: number }
  | { kind: "self"; carrierOrganizationId: number; organizationId: number }
  | { kind: "scope"; carrierOrganizationId: null; organizationId: number };

const employmentRows = [
  { id: 10, organizationId: 101, clientCode: "iam-admin" },
  { id: 20, organizationId: 201, clientCode: "custom-admin" },
];
const preloadedEmployments = employmentRows.map(({ organizationId, clientCode }) => ({
  organizationId,
  roles: [{ roleCode: "iam:hr-admin", clientCode }],
}));

function rootRow(carrierOrganizationId: number, organizationId: number): ScopeRow {
  return { kind: "root", carrierOrganizationId, organizationId };
}

function selfRow(carrierOrganizationId: number): ScopeRow {
  return { kind: "self", carrierOrganizationId, organizationId: carrierOrganizationId };
}

function scopeRow(organizationId: number): ScopeRow {
  return { kind: "scope", carrierOrganizationId: null, organizationId };
}

function fixture(adminClientCodes?: readonly string[], scopeRows?: readonly ScopeRow[]) {
  const encoder = new TextEncoder();
  const unsafe = mock((query: string, params: readonly unknown[]) => {
    if (query.includes('from "employment"')) {
      const rows = employmentRows.map(({ id, organizationId }) => [id, organizationId]);
      return {
        async raw() {
          return Object.assign(
            rows.map((row) => row.map((value) => encoder.encode(String(value)))),
            { columns: ["id", "dept_id"].map((name) => ({ name, type: 23, parser: Number })) },
          );
        },
      };
    }
    if (query.includes("with carrier_roots as materialized")) {
      const [carrierIds] = params;
      if (!Array.isArray(carrierIds)) throw new Error("Missing carrier IDs");
      return Promise.resolve(
        scopeRows ??
          (
            [
              [101, 100],
              [201, 200],
            ] as const
          ).flatMap(([carrier, root]) =>
            carrierIds.includes(carrier)
              ? [rootRow(carrier, root), selfRow(carrier), scopeRow(root), scopeRow(carrier)]
              : [],
          ),
      );
    }
    throw new Error(`Unexpected query: ${query}`);
  });
  const client = Object.assign(postgres(), { unsafe });
  const resolveEffectiveRoles = mock(
    async ({ employmentIds, clientCodes }: ResolveEffectiveRolesInput) =>
      new Map(
        employmentRows
          .filter(({ id, clientCode }) => employmentIds.includes(id) && clientCodes?.includes(clientCode))
          .map(({ id }) => [id, [{ id, roleCode: "iam:hr-admin" }]]),
      ),
  );
  const resolver = createHrAdministrationScopeResolver({
    db: createDrizzle(client),
    adminClientCodes,
    roleAssignmentResolver: { resolveEffectiveRoles },
  });
  return { resolver, resolveEffectiveRoles, unsafe };
}

test("uses only the configured admin client to determine HR scope", async () => {
  const { resolver } = fixture(["custom-admin"]);
  const scope = await resolver.resolveForActor(42);
  expect(scope).toEqual({ rootOrganizationIds: [200], organizationIds: [200, 201] });
});

test("standalone scope combines grants from multiple configured clients in one role lookup", async () => {
  const codes = ["custom-admin", "iam-admin"];
  const { resolver, resolveEffectiveRoles, unsafe } = fixture(codes);

  expect(await resolver.resolveForActor(42)).toEqual({
    rootOrganizationIds: [100, 200],
    organizationIds: [100, 101, 200, 201],
  });
  expect(resolveEffectiveRoles.mock.calls).toEqual([[{ employmentIds: [10, 20], clientCodes: codes }]]);
  expect(unsafe.mock.calls.map(([, params]) => params)).toEqual([
    [42],
    [
      [101, 201],
      [101, 201],
    ],
  ]);
});

test("defaults to the iam-admin client", async () => {
  const { resolver } = fixture();
  expect(await resolver.resolveForActor(42)).toEqual({ rootOrganizationIds: [100], organizationIds: [100, 101] });
});

test.each([[[]], [["unknown-admin"]]])("returns no HR scope with no matching admin client (%j)", async (codes) => {
  const { resolver } = fixture(codes);
  expect(await resolver.resolveForActor(42)).toBeNull();
});

test("uses preloaded roles and reads the roots and descendants in one statement", async () => {
  const { resolver, resolveEffectiveRoles, unsafe } = fixture();

  expect(await resolver.resolveForActor(42, { preloadedEmployments })).toEqual({
    rootOrganizationIds: [100],
    organizationIds: [100, 101],
  });
  expect(resolveEffectiveRoles).not.toHaveBeenCalled();
  expect(unsafe.mock.calls.map(([, params]) => params)).toEqual([[[101], [101]]]);
});

test("skips all reads when preloaded employments carry no matching grant", async () => {
  const { resolver, resolveEffectiveRoles, unsafe } = fixture();
  const nonCarrier = {
    organizationId: 101,
    roles: [
      { roleCode: "iam:hr-admin", clientCode: null },
      { roleCode: "iam:hr-admin", clientCode: "other-client" },
      { roleCode: "iam:other", clientCode: "iam-admin" },
    ],
  };

  expect(await resolver.resolveForActor(42, { preloadedEmployments: [] })).toBeNull();
  expect(await resolver.resolveForActor(42, { preloadedEmployments: [nonCarrier] })).toBeNull();
  expect(resolveEffectiveRoles).not.toHaveBeenCalled();
  expect(unsafe).not.toHaveBeenCalled();
});

test.each([
  { name: "a broken root chain", rows: [] },
  {
    name: "multiple roots",
    rows: [rootRow(101, 100), rootRow(101, 200), selfRow(101), scopeRow(100), scopeRow(200), scopeRow(101)],
  },
  { name: "a soft-deleted carrier", rows: [rootRow(101, 100), scopeRow(100)] },
  {
    name: "a non-root carrier missing its own depth-0 self-closure",
    rows: [rootRow(101, 100), scopeRow(100), scopeRow(101)],
  },
  { name: "a root without self-closure", rows: [rootRow(101, 100), selfRow(101), scopeRow(101)] },
])("fails closed with $name on preloaded and standalone paths", async ({ rows }) => {
  const { resolver } = fixture(undefined, rows);

  expect(await resolver.resolveForActor(42, { preloadedEmployments })).toBeNull();
  expect(await resolver.resolveForActor(42)).toBeNull();
});
