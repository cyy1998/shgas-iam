import { expect, test } from "bun:test";
import { createDrizzle } from "@backend/platform/db";
import postgres from "postgres";
import { createHrAdministrationScopeResolver } from "../internal/hr-administration-scope.resolver";

function fixture(adminClientCodes?: readonly string[]) {
  const clientIdsByCode = new Map([
    ["iam-admin", 1],
    ["custom-admin", 2],
  ]);
  const rootByEmployment = new Map([
    [10, 100],
    [20, 200],
  ]);
  const client = Object.assign(postgres(), {
    unsafe(query: string, params: readonly unknown[]) {
      return {
        async values() {
          if (query.includes('from "client"')) {
            return [...clientIdsByCode.entries()]
              .filter(([code]) => params.includes(code) && params.includes(false))
              .map(([, id]) => [id]);
          }
          if (query.includes('from "employment"')) {
            return [...rootByEmployment.entries()];
          }
          if (query.includes('"hr_scope_organization"')) {
            return [...rootByEmployment.values()].filter((id) => params.includes(id)).flatMap((id) => [[id], [id + 1]]);
          }
          if (query.includes('from "organization_closure"')) {
            return [...rootByEmployment.values()].filter((id) => params.includes(id)).map((id) => [id, id]);
          }
          throw new Error(`Unexpected query: ${query}`);
        },
      };
    },
  });
  return createHrAdministrationScopeResolver({
    db: createDrizzle(client),
    adminClientCodes,
    roleAssignmentResolver: {
      async resolveEffectiveRoles({ clientId }) {
        if (clientId === 1) return new Map([[10, [{ id: 1, roleCode: "iam:hr-admin" }]]]);
        if (clientId === 2) return new Map([[20, [{ id: 2, roleCode: "iam:hr-admin" }]]]);
        return new Map();
      },
    },
  });
}

test("uses only the configured admin client to determine HR scope", async () => {
  const scope = await fixture(["custom-admin"]).resolveForActor(42);
  expect(scope).toEqual({ rootOrganizationIds: [200], organizationIds: [200, 201] });
});

test("combines the HR scopes carried by multiple configured admin clients", async () => {
  const scope = await fixture(["custom-admin", "iam-admin"]).resolveForActor(42);
  expect(scope).toEqual({ rootOrganizationIds: [100, 200], organizationIds: [100, 101, 200, 201] });
});

test("defaults to the iam-admin client", async () => {
  const scope = await fixture().resolveForActor(42);
  expect(scope).toEqual({ rootOrganizationIds: [100], organizationIds: [100, 101] });
});

test.each([[[]], [["unknown-admin"]]])("returns no HR scope with no matching admin client (%j)", async (codes) => {
  const scope = await fixture(codes).resolveForActor(42);
  expect(scope).toBeNull();
});
