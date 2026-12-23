import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { namedInterfaceFiles } from "../architecture-backend-interfaces.ts";
import { analyzeRepositoryArchitecture } from "../architecture-guard.ts";

const backend = "apps/iam-backend/src";
const gateway = "apps/gateway/src";
const admin = "apps/admin/src";
const sso = "apps/sso/src";
const contracts = "packages/contracts-core/src";
const directory = "packages/contracts-directory/src";
const auth = "packages/contracts-auth/src";

function analyze(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "iam-arch-guard-test-"));
  function write(file: string, content: string) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  try {
    write("pnpm-workspace.yaml", 'packages: ["apps/*", "packages/*"]');
    // The repository-wide asset and bundle checks run even for a fixture with one workspace.
    const assets = "apps/sso/public/cap";
    cpSync(join(import.meta.dir, "../..", assets), join(root, assets), { recursive: true });
    for (const role of ["auth", "sso", "integration", "admin", "worker", "ops"]) {
      write(`${backend}/entry/${role}.ts`, "export {};");
    }
    write(`${gateway}/main.ts`, "export {};");

    const workspaces = new Set(Object.keys(files).map((file) => file.split("/").slice(0, 2).join("/")));
    for (const workspace of workspaces) {
      const src = `${workspace}/src`;
      const name = src === backend ? "backend" : src === gateway ? "gateway-apisix" : workspace.split("/")[1];
      const kind = src === admin || src === sso ? "frontend" : "backend";
      write(
        `${workspace}/package.json`,
        JSON.stringify({
          name: `@iam/${name}`,
          iamWorkspace: workspace.startsWith("apps/") ? { kind } : undefined,
          exports: { ".": "./src/index.ts", "./*": "./src/*/index.ts" },
        }),
      );
      write(
        `${workspace}/tsconfig.json`,
        JSON.stringify({ compilerOptions: { paths: { [`@${name}/*`]: ["./src/*"] } } }),
      );
      if (src === backend) {
        for (const file of namedInterfaceFiles) write(file, "export {};");
      }
    }
    for (const [file, content] of Object.entries(files)) write(file, content);
    return analyzeRepositoryArchitecture(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function violation(ruleId: string, file: string, message: string, line = 1) {
  return { ruleId, file, line, message: expect.stringContaining(message) };
}

describe("Docker build closure", () => {
  function check(depsCopy = "", assetCopy = "") {
    const dockerfile = [
      "ARG BUILD_BASE=deps",
      "ARG OUTPUT=builder",
      "FROM node AS deps",
      depsCopy,
      `FROM \${BUILD_BASE} AS builder`,
      "WORKDIR /app",
      "COPY apps/sso/ ./apps/sso/",
      `FROM \${ASSET_BASE_IMAGE:-scratch} AS asset`,
      "COPY --from=$OUTPUT --chown=1000:1000 /app/apps/sso/dist/ /dist/",
      assetCopy,
      "FROM nginx AS runner",
      `COPY --from=\${UNSET:-builder} /app/apps/sso/dist/ /usr/share/nginx/html/`,
    ].join("\n");
    return analyze({
      "apps/sso/Dockerfile": dockerfile,
      "packages/unrelated/src/index.ts": "export {};",
    }).filter(({ ruleId }) => ruleId === "docker-build-closure");
  }

  test("follows global ARGs and COPY flags for both terminal targets", () => {
    expect(check()).toEqual([]);
  });

  test("includes the transitive default deps stage in each target's closure", () => {
    expect(check("COPY packages/unrelated/ ./packages/unrelated/")).toEqual([
      violation("docker-build-closure", "apps/sso/Dockerfile", '(asset) copies "packages/unrelated/"'),
      violation("docker-build-closure", "apps/sso/Dockerfile", '(runner) copies "packages/unrelated/"'),
    ]);
  });

  test("rejects a leak isolated to the non-final asset target", () => {
    expect(check("", "COPY packages/unrelated/ /dist/")).toEqual([
      violation("docker-build-closure", "apps/sso/Dockerfile", '(asset) copies "packages/unrelated/"'),
    ]);
  });
});

describe("dependency cycles", () => {
  test("reports one real cycle per component, including type edges, JS, aliases and self-loops", () => {
    const result = analyze({
      [`${admin}/utils/a.ts`]: 'import type { B } from "@admin/utils/b.js"; import "./c";',
      [`${admin}/utils/b.ts`]: 'export type B = string;\nexport type { A } from "./a";',
      [`${admin}/utils/c.ts`]: 'import "./a";',
      [`${backend}/directory/user/a.ts`]: 'type B = import("./b").B;',
      [`${backend}/directory/user/b/index.ts`]: 'export type { A } from "@backend/directory/user/a";',
      [`${gateway}/domain/a.mjs`]: 'void import("./b.cjs");',
      [`${gateway}/domain/b.cjs`]: 'require("./a.mjs");',
      [`${contracts}/http/a.js`]: 'export * from "./b.mjs";',
      [`${contracts}/http/b.mjs`]: 'import "./a.js";',
      [`${auth}/auth/self.ts`]: 'import "./self";',
    });
    expect(result).toEqual([
      violation(
        "backend-import-cycle",
        `${backend}/directory/user/b/index.ts`,
        "Import cycle: directory/user/a.ts -> directory/user/b/index.ts -> directory/user/a.ts.",
      ),
      violation("contracts-import-cycle", `${auth}/auth/self.ts`, "Import cycle: auth/self.ts -> auth/self.ts."),
      violation(
        "contracts-import-cycle",
        `${contracts}/http/b.mjs`,
        "Import cycle: http/a.js -> http/b.mjs -> http/a.js.",
      ),
      violation(
        "frontend-import-cycle",
        `${admin}/utils/b.ts`,
        "Import cycle: utils/a.ts -> utils/b.ts -> utils/a.ts.",
        2,
      ),
      violation(
        "gateway-import-cycle",
        `${gateway}/domain/b.cjs`,
        "Import cycle: domain/a.mjs -> domain/b.cjs -> domain/a.mjs.",
      ),
    ]);
  });

  test("finds the closing import inside an SCC reached through a different member", () => {
    const result = analyze({
      [`${admin}/utils/a.ts`]: 'import "./d";',
      [`${admin}/utils/b.ts`]: 'import "./c";',
      [`${admin}/utils/c.ts`]: 'import "./d"; import "./leaf";',
      [`${admin}/utils/d.ts`]: 'import "./b";',
      [`${admin}/utils/leaf.ts`]: "export {};",
    });
    expect(result).toEqual([
      violation("frontend-import-cycle", `${admin}/utils/d.ts`, "utils/b.ts -> utils/c.ts -> utils/d.ts -> utils/b.ts"),
    ]);
  });

  test("detects module cycles across different files without a file cycle", () => {
    const result = analyze({
      [`${backend}/directory/employment/write.ts`]: 'import type { User } from "../user/read";',
      [`${backend}/directory/employment/read.ts`]: "export type Job = string;",
      [`${backend}/directory/user/write.ts`]: 'export type { Job } from "../employment/read";',
      [`${backend}/directory/user/read.ts`]: "export type User = string;",
      [`${gateway}/application/a.ts`]: 'import "../domain/b";',
      [`${gateway}/domain/b.ts`]: "",
      [`${gateway}/domain/c.ts`]: 'import type { Port } from "../application/d";',
      [`${gateway}/application/d.ts`]: "export type Port = string;",
      [`${sso}/features/login/entry.ts`]: 'import "@sso/features/recovery/read";',
      [`${sso}/features/recovery/read.ts`]: "",
      [`${sso}/features/recovery/entry.ts`]: 'export type { Login } from "../login/read";',
      [`${sso}/features/login/read.ts`]: "export type Login = string;",
      [`${contracts}/custom-sso/code.ts`]: 'import "../subject-projection/types";',
      [`${contracts}/subject-projection/types.ts`]: "",
      [`${contracts}/subject-projection/code.ts`]: 'export type { Claim } from "../custom-sso/types";',
      [`${contracts}/custom-sso/types.ts`]: "export type Claim = string;",
    });
    expect(result).toEqual([
      violation(
        "backend-module-cycle",
        `${backend}/directory/user/write.ts`,
        "Module cycle: directory/employment -> directory/user -> directory/employment.",
      ),
      violation(
        "contracts-module-cycle",
        `${contracts}/subject-projection/code.ts`,
        "Module cycle: custom-sso -> subject-projection -> custom-sso.",
      ),
      violation(
        "frontend-module-cycle",
        `${sso}/features/recovery/entry.ts`,
        "Module cycle: features/login -> features/recovery -> features/login.",
      ),
      violation(
        "gateway-module-cycle",
        `${gateway}/domain/c.ts`,
        "Module cycle: application -> domain -> application.",
      ),
      violation("gateway-module-matrix", `${gateway}/domain/c.ts`, "../application/d"),
    ]);
  });
});

describe("backend boundaries", () => {
  test("allows private imports within a submodule, named interfaces from other owners and injected fetch", () => {
    expect(
      analyze({
        [`${backend}/directory/employment/admin.ts`]: 'import "./internal/rules";',
        [`${backend}/directory/employment/internal/rules.ts`]: 'import "@backend/platform/runtime/pagination";',
        [`${backend}/surfaces/integration/bootstrap.ts`]:
          'import "@backend/directory/employment/purveyor-registration"; import "@backend/platform/runtime/audit";',
        [`${backend}/directory/domain/user/index.ts`]: "export const run = (fetch: () => void) => fetch();",
        [`${backend}/documents/filter-engine/filter-sql.ts`]: 'import "@backend/platform/db/sql";',
      }),
    ).toEqual([]);
  });

  test("keeps internal directories private even for the same owner and nested submodules", () => {
    const result = analyze({
      [`${backend}/directory/employment/internal/index.ts`]: "",
      [`${backend}/directory/user/read.ts`]: 'import "@backend/directory/employment/internal";',
      [`${backend}/directory/role/internal/admin/internal/read.ts`]: "",
      [`${backend}/directory/role/internal/use.ts`]: 'import "./admin/internal/read";',
      [`${backend}/platform/runtime/redis/fixed-window-counter.ts`]: "",
      [`${backend}/identity/session-kernel/index.ts`]: 'import "@backend/platform/runtime/redis/fixed-window-counter";',
    });
    expect(result).toEqual([
      violation(
        "backend-submodule-privacy",
        `${backend}/directory/role/internal/use.ts`,
        `private to "${backend}/directory/role/internal/admin"`,
      ),
      violation(
        "backend-submodule-privacy",
        `${backend}/directory/user/read.ts`,
        `private to "${backend}/directory/employment"`,
      ),
      violation("named-interface-privacy", `${backend}/identity/session-kernel/index.ts`, "fixed-window-counter"),
    ]);
  });

  test("rejects storage, HTTP and Redis through relative paths, aliases and package exports", () => {
    const file = `${backend}/directory/domain/user/value.ts`;
    const other = `${backend}/protocols/oidc/storage.ts`;
    const result = analyze({
      [file]: [
        'import type { Tx } from "@backend/platform/db";',
        'import "../../../platform/runtime/redis/connection";',
        'import "@backend/platform/http/core/create-router";',
        'import "@iam/backend/platform/db";',
        'fetch("url");',
      ].join("\n"),
      [other]: 'import "@backend/platform/db/sql";\nimport "drizzle-orm/pg-core";\nimport "postgres";',
    });
    expect(result.filter((v) => v.ruleId === "backend-core-purity")).toEqual([
      violation("backend-core-purity", file, "@backend/platform/db"),
      violation("backend-core-purity", file, "redis/connection", 2),
      violation("backend-core-purity", file, "http/core/create-router", 3),
      violation("backend-core-purity", file, "@iam/backend/platform/db", 4),
      violation("backend-core-purity", file, 'global "fetch"', 5),
      violation("backend-core-purity", other, "@backend/platform/db/sql"),
      violation("backend-core-purity", other, "drizzle-orm/pg-core", 2),
      violation("backend-core-purity", other, "postgres", 3),
    ]);
  });

  test("protects policy and use-case files, including document build sources and unit-of-work testing helpers", () => {
    const modules = [
      "directory/client/admin-schema",
      "directory/role/internal/list.policy",
      "directory/user/effective-roles",
      "directory/effective-roles",
      "documents/core/user/build/document-build-input",
      "documents/core/user/build/document-builder.core",
      "documents/core/user/user-document-filter",
      "documents/filter-engine/filter-transport",
      "identity/authentication/internal/login/login-with-mobile.use-case",
      "identity/authentication/internal/wechat-qr/wechat-qr-completion.use-case",
      "identity/credentials/internal/recovery-core",
      "identity/login-restriction/login-restriction",
      "platform/runtime/audit/index",
      "platform/runtime/pagination/index",
      "platform/unit-of-work/testing",
      "protocols/custom-sso/protocol/operations",
      "protocols/oidc/token-record",
      "protocols/oidc/token-policy",
    ];
    const files = modules.map((path) => `${backend}/${path}.ts`).sort();
    const result = analyze(Object.fromEntries(files.map((file) => [file, 'globalThis.fetch("url");'])));
    expect(result).toEqual(files.map((file) => violation("backend-core-purity", file, 'global "fetch"')));
  });

  test("rejects server and database libraries even as type imports", () => {
    const file = `${backend}/platform/unit-of-work/tx.ts`;
    const packages = [
      "drizzle-orm",
      "drizzle-zod",
      "postgres",
      "ioredis",
      "pg-boss",
      "@bull-board/api",
      "hono",
      "@hono/bun",
      "@trpc/server",
      "@cap.js/server",
      "pngjs",
    ];
    const result = analyze({ [file]: packages.map((pkg, i) => `import type { T${i} } from "${pkg}";`).join("\n") });
    expect(result.filter((v) => v.ruleId === "backend-core-purity")).toEqual(
      packages.map((pkg, i) => violation("backend-core-purity", file, `"${pkg}"`, i + 1)),
    );
  });
});

describe("gateway boundaries", () => {
  test("assembles HTTP and adapters in composition and keeps injected network access local", () => {
    expect(
      analyze({
        [`${gateway}/main.ts`]: 'import "./composition"; import "./platform/env";',
        [`${gateway}/composition/index.ts`]: 'import "../adapters/apisix/client"; import "../http/router";',
        [`${gateway}/http/router.ts`]: 'import "../application/publish";',
        [`${gateway}/application/publish.ts`]: 'import "../domain/plan"; export const run = ({ fetch }) => fetch();',
        [`${gateway}/domain/plan.ts`]: "export const plan = (client) => client.fetch();",
        [`${gateway}/adapters/apisix/client.ts`]: 'import "./url"; import "../../application/publish";',
        [`${gateway}/adapters/apisix/url.ts`]: "",
        [`${gateway}/platform/env.ts`]: "",
      }),
    ).toEqual([]);
  });

  test("rejects unknown layers, sibling adapters and reverse imports", () => {
    const result = analyze({
      [`${gateway}/adapters/apisix/a.ts`]: 'import "../postgres/b";',
      [`${gateway}/adapters/postgres/b.ts`]: 'import "../apisix/c";',
      [`${gateway}/adapters/apisix/c.ts`]: "",
      [`${gateway}/adapters/shared.ts`]: "",
      [`${gateway}/application/port.ts`]: 'import "../adapters/apisix/a";',
      [`${gateway}/http/router.ts`]: 'import "../domain/plan";',
      [`${gateway}/domain/plan.ts`]: "",
      [`${gateway}/platform/env.ts`]: 'import "../http/router";',
      [`${gateway}/shared.mjs`]: "",
    });
    expect(result).toEqual([
      violation(
        "gateway-module-cycle",
        `${gateway}/adapters/postgres/b.ts`,
        "adapters/apisix -> adapters/postgres -> adapters/apisix",
      ),
      violation("gateway-module-matrix", `${gateway}/adapters/apisix/a.ts`, "../postgres/b"),
      violation("gateway-module-matrix", `${gateway}/adapters/postgres/b.ts`, "../apisix/c"),
      violation("gateway-module-matrix", `${gateway}/adapters/shared.ts`, "known layer"),
      violation("gateway-module-matrix", `${gateway}/application/port.ts`, "../adapters/apisix/a"),
      violation("gateway-module-matrix", `${gateway}/http/router.ts`, "../domain/plan"),
      violation("gateway-module-matrix", `${gateway}/platform/env.ts`, "../http/router"),
      violation("gateway-module-matrix", `${gateway}/shared.mjs`, "known layer"),
    ]);
  });

  for (const layer of ["domain", "application"]) {
    test(`blocks gateway ${layer} runtime dependencies and global fetch`, () => {
      const file = `${gateway}/${layer}/run.mjs`;
      const packages = [
        "hono",
        "@hono/bun",
        "postgres",
        "pino",
        "@iam/contracts-core/http",
        "node:path",
        "bun:test",
        "bun",
      ];
      const rule = `gateway-${layer}-purity`;
      const result = analyze({
        [file]: [
          ...packages.map((pkg) => `import "${pkg}";`),
          'fetch("url");',
          'globalThis["fetch"]("url");',
          'import "yaml";',
        ].join("\n"),
      });
      expect(result.filter((v) => v.ruleId === rule)).toEqual([
        ...packages.map((pkg, i) => violation(rule, file, `"${pkg}"`, i + 1)),
        violation(rule, file, 'global "fetch"', 9),
        violation(rule, file, 'global "fetch"', 10),
        ...(layer === "domain" ? [violation(rule, file, '"yaml"', 11)] : []),
      ]);
    });
  }
});

describe("frontend boundaries", () => {
  test("allows UI hooks, domain imports, type syntax, property names and local bindings", () => {
    expect(
      analyze({
        [`${admin}/app/shell.tsx`]: 'import "@admin/pages/users";',
        [`${admin}/pages/users/index.tsx`]: 'import "./list"; import "@admin/features/users/read";',
        [`${admin}/pages/users/list.tsx`]: 'import "@admin/components/table";',
        [`${admin}/features/users/read.ts`]: 'import "@admin/features/accounts/read";',
        [`${admin}/features/accounts/read.ts`]: 'import "@admin/domain/account";',
        [`${admin}/components/table.tsx`]: 'import "antd"; import "@admin/hooks/useAccount";',
        [`${admin}/hooks/useAccount.ts`]: 'import "react"; import "@admin/domain/account";',
        [`${admin}/domain/account.ts`]: `
        import { window as localWindow, fetch } from "./ports";
        interface View extends EventSource {}
        type Shape = { location: typeof location; window: Window; fetch: typeof fetch };
        export function read(location: string, obj: Shape, { navigator: name }: { navigator: string }) {
          const history = location;
          return { history, location: obj.window, window: obj.location, name, fn: fetch, localWindow };
        }
        export const close = ({ document }: { document: string }) => document;
        const obj = { fetch() {}, get window() { return 1; } };
        obj.fetch();
      `,
        [`${admin}/domain/ports.ts`]: 'export const window = "local", fetch = () => window;',
        [`${sso}/domain/local.js`]: 'const location = "local"; const value = { location };',
        [`${sso}/domain/__tests__/fixture.ts`]: 'window.location; fetch("url");',
      }),
    ).toEqual([]);
  });

  test("rejects the old app exceptions, other pages and domain access to utilities", () => {
    const result = analyze({
      [`${admin}/pages/list/index.tsx`]: 'import "@admin/app/access";\nimport "../edit/form";',
      [`${admin}/pages/edit/form.tsx`]: "",
      [`${admin}/app/access.ts`]: "",
      [`${sso}/features/login/read.ts`]: 'import "../../app/feedback";',
      [`${sso}/app/feedback.ts`]: "",
      [`${sso}/domain/login.ts`]: 'import "../utils/browser";',
      [`${sso}/utils/browser.ts`]: "",
    });
    expect(result).toEqual([
      violation("frontend-module-matrix", `${admin}/pages/list/index.tsx`, "@admin/app/access"),
      violation("frontend-module-matrix", `${admin}/pages/list/index.tsx`, "same slice", 2),
      violation("frontend-module-matrix", `${sso}/domain/login.ts`, "../utils/browser"),
      violation("frontend-module-matrix", `${sso}/features/login/read.ts`, "../../app/feedback"),
    ]);
  });

  test("checks global references in expressions, including shorthand, without leaking a local scope", () => {
    const file = `${sso}/domain/login.ts`;
    const result = analyze({
      [file]: [
        "function local(window: Window) { return window.location; }",
        "window.location.href;",
        "document.title;",
        "localStorage.getItem('x');",
        "sessionStorage.clear();",
        "navigator.language;",
        "const state = { location };",
        "const send = fetch;",
        "new EventSource('url');",
        "new XMLHttpRequest();",
        "new PopStateEvent('popstate');",
        "history.back();",
        "globalThis.fetch('url');",
        "fetch('url');",
        "class Stream extends EventSource {}",
      ].join("\n"),
    });
    const globals = [
      "window",
      "document",
      "localStorage",
      "sessionStorage",
      "navigator",
      "location",
      "fetch",
      "EventSource",
      "XMLHttpRequest",
      "PopStateEvent",
      "history",
      "fetch",
      "fetch",
      "EventSource",
    ];
    expect(result).toEqual(
      globals.map((name, i) => violation("frontend-domain-purity", file, `global "${name}"`, i + 2)),
    );
  });

  test("keeps React out of service and utility modules and Ant Design out of hooks", () => {
    const result = analyze({
      [`${admin}/services/api.ts`]: 'import type { ReactNode } from "react";',
      [`${admin}/utils/title.js`]: 'import "react/jsx-runtime";',
      [`${sso}/constants/urls.ts`]: 'export * from "react-router-dom";',
      [`${sso}/hooks/useLogin.ts`]: 'import "@ant-design/icons";',
      [`${sso}/lib/client.ts`]: 'import "react-router";',
      [`${sso}/types/user.ts`]: 'import "react-dom/client";',
    });
    expect(result).toEqual([
      violation("frontend-framework-boundary", `${admin}/services/api.ts`, '"react"'),
      violation("frontend-framework-boundary", `${admin}/utils/title.js`, "react/jsx-runtime"),
      violation("frontend-framework-boundary", `${sso}/constants/urls.ts`, "react-router-dom"),
      violation("frontend-framework-boundary", `${sso}/hooks/useLogin.ts`, "@ant-design/icons"),
      violation("frontend-framework-boundary", `${sso}/lib/client.ts`, '"react-router"'),
      violation("frontend-framework-boundary", `${sso}/types/user.ts`, "react-dom/client"),
    ]);
  });

  test("keeps the domain independent of UI, RPC, CAP and server runtimes", () => {
    const file = `${admin}/domain/model.ts`;
    const packages = [
      "react",
      "antd",
      "@ant-design/icons",
      "@trpc/client",
      "cap-widget",
      "node:path",
      "bun:test",
      "bun",
    ];
    const result = analyze({ [file]: packages.map((pkg) => `import "${pkg}";`).join("\n") });
    expect(result).toEqual([
      ...packages.map((pkg, i) => violation("frontend-domain-purity", file, `"${pkg}"`, i + 1)),
      ...packages.slice(0, 4).map((pkg, i) => violation("frontend-framework-boundary", file, `"${pkg}"`, i + 1)),
    ]);
  });
});

describe("shared contracts", () => {
  test("allows relative imports, tests and type-only tRPC use in the generated Admin router", () => {
    expect(
      analyze({
        [`${directory}/admin-router.generated.ts`]:
          'import type { Router } from "@trpc/server"; export type { AnyRouter } from "@trpc/server";',
        [`${contracts}/index.ts`]: 'export type { Claim } from "./subject-claim";',
        [`${contracts}/subject-claim.ts`]: "export type Claim = string;",
        [`${contracts}/__tests__/check.type-contract.ts`]: 'import "@iam/contracts-core";',
        [`${contracts}/model.type-contract.test.ts`]: 'import "bun:test";',
      }),
    ).toEqual([]);
  });

  test("rejects own exports, hidden cycles via the package name and production type-contract files", () => {
    const file = `${contracts}/auth/model.ts`;
    const result = analyze({
      [`${contracts}/index.ts`]: 'export * from "./auth/model";',
      [file]: 'import "@iam/contracts-core";\nimport "@iam/contracts-core/http";',
      [`${auth}/auth/login.type-contract.ts`]: "",
    });
    expect(result).toEqual([
      violation("contracts-import-cycle", `${contracts}/index.ts`, "auth/model.ts -> index.ts -> auth/model.ts"),
      violation("contracts-module-cycle", `${contracts}/index.ts`, "auth -> index -> auth"),
      violation("contracts-purity", `${auth}/auth/login.type-contract.ts`, "__tests__"),
      violation("contracts-purity", file, 'own export "@iam/contracts-core"'),
      violation("contracts-purity", file, 'own export "@iam/contracts-core/http"', 2),
    ]);
  });

  test("rejects runtime and UI packages and restricts the generated router exception to type imports", () => {
    const file = `${contracts}/http/response.mjs`;
    const packages = [
      "hono",
      "@hono/bun",
      "drizzle-orm/pg-core",
      "drizzle-zod",
      "postgres",
      "ioredis",
      "pg-boss",
      "react",
      "react-dom",
      "react-router",
      "react-router-dom",
      "antd",
      "@ant-design/icons",
      "node:path",
      "bun:test",
      "bun",
    ];
    const result = analyze({
      [file]: packages.map((pkg) => `export * from "${pkg}";`).join("\n"),
      [`${directory}/admin-router.generated.ts`]: 'import { type Router, initTRPC } from "@trpc/server";',
      [`${directory}/audit/model.ts`]: 'import type { Router } from "@trpc/server";',
    });
    expect(result.filter((v) => v.ruleId === "contracts-purity")).toEqual([
      ...packages.map((pkg, i) => violation("contracts-purity", file, `"${pkg}"`, i + 1)),
      violation("contracts-purity", `${directory}/admin-router.generated.ts`, "@trpc/server"),
      violation("contracts-purity", `${directory}/audit/model.ts`, "@trpc/server"),
    ]);
  });

  test("blocks import.meta.require, aliased globals and non-literal dynamic loads across pure layers", () => {
    const backendCore = `${backend}/directory/domain/user/rule.ts`;
    const gatewayApp = `${gateway}/application/use-case.ts`;
    const frontendDomain = `${admin}/domain/rule.ts`;
    const contractFile = `${contracts}/loader.ts`;
    const result = analyze({
      [backendCore]: 'const orm = import.meta.require("drizzle-orm");\nexport const fn = fetch;\nvoid orm;',
      [gatewayApp]:
        "export const env = process.env;\nexport const runtime = Bun.version;\nexport async function load(name: string) { return import(name); }",
      [frontendDomain]: "export const { location: loc } = globalThis;\nexport const workerSelf = self;",
      [contractFile]: "export async function load(name: string) { return import(name); }",
    });
    expect(result.filter((v) => v.ruleId !== "undeclared-production-dependency")).toEqual([
      violation("backend-core-purity", backendCore, '"drizzle-orm"', 1),
      violation("backend-core-purity", backendCore, 'global "fetch"', 2),
      violation("contracts-purity", contractFile, "literal module specifier", 1),
      violation("frontend-domain-purity", frontendDomain, 'global "globalThis"', 1),
      violation("frontend-domain-purity", frontendDomain, 'global "self"', 2),
      violation("gateway-application-purity", gatewayApp, 'global "process"', 1),
      violation("gateway-application-purity", gatewayApp, 'global "Bun"', 2),
      violation("gateway-module-matrix", gatewayApp, "literal module specifier", 3),
    ]);
  });
});
