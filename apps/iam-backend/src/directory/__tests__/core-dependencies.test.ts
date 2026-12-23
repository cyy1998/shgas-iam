import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("directory policies and DTOs can load without server or persistence dependencies", async () => {
  const root = resolve(import.meta.dir, "..");
  const domain = new Bun.Glob("domain/**/*.ts").scanSync({ cwd: root });
  const entrypoints = [
    ...Array.from(domain).filter((file) => !file.includes("/__tests__/")),
    "admin/audit-schema.ts",
    "client/admin-schema.ts",
    "client/sso-schema.ts",
    "client/internal/admin-types.ts",
    "position/admin-schema.ts",
    "role/admin-schema.ts",
    "user/internal/admin-schema.ts",
    "authorization/internal/hr-administration-scope.policy.ts",
    "assignment-resolution/organization-responsibility/internal/assignment-policy.ts",
    "assignment-resolution/role-assignment/internal/effective-roles.ts",
    "delegation/internal/delegation-core.ts",
    "delegation/internal/resolution-core.ts",
    "system-config/internal/admin-core.ts",
    "system-config/internal/runtime-core.ts",
  ].map((file) => resolve(root, file));
  const { metafile } = await Bun.build({ entrypoints, target: "bun", metafile: true });
  if (!metafile) throw new Error("Missing directory dependency graph");
  const infrastructure =
    /(?:^|\/)(?:drizzle-orm|drizzle-zod|postgres|ioredis|pg-boss|hono|@trpc\/server|platform\/(?:db|runtime\/redis|http))(?:\/|$)/;
  expect(Object.keys(metafile.inputs).filter((file) => infrastructure.test(file))).toEqual([]);
});
