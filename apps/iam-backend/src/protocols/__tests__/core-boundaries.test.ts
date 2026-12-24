import { expect, test } from "bun:test";
import { resolve } from "node:path";

const source = resolve(import.meta.dir, "../..");
const cores = [
  ...new Bun.Glob("identity/**/internal/**/*-core.ts").scanSync({ cwd: source }),
  ...new Bun.Glob("identity/authentication/internal/login/login-with-*.use-case.ts").scanSync({ cwd: source }),
  "protocols/authentication-continuation.ts",
  "protocols/custom-sso/protocol/authorization.ts",
  "protocols/custom-sso/protocol/operations.ts",
  "protocols/oidc/authorization.ts",
  "protocols/oidc/tokens.ts",
  "protocols/oidc/logout.ts",
  "protocols/oidc/userinfo.ts",
];

test("identity and protocol cores bundle without storage, network or CAPTCHA adapters", async () => {
  const build = await Bun.build({
    entrypoints: cores.map((path) => resolve(source, path)),
    target: "bun",
    packages: "external",
    splitting: true,
    metafile: true,
  });
  const forbidden = /^(?:drizzle-orm|postgres|ioredis|pg-boss|hono|@trpc\/server|@cap\.js\/server|pngjs)(?:\/|$)/u;
  const scanner = new Bun.Transpiler({ loader: "js" });
  if (!build.metafile) throw new Error("Missing core bundle metadata");
  const outputs = Object.values(build.metafile.outputs);
  expect(outputs.filter((output) => output.entryPoint)).toHaveLength(cores.length);
  for (const output of outputs) {
    expect(Object.keys(output.inputs).filter((path) => /\bplatform\/(?:db|http|runtime\/redis)\//u.test(path))).toEqual(
      [],
    );
  }
  for (const artifact of build.outputs) {
    const js = await artifact.text();
    expect(scanner.scanImports(js).filter(({ path }) => forbidden.test(path))).toEqual([]);
    expect(/\bfetch\s*\(/u.test(js)).toBe(false);
  }
});
