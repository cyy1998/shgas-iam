import { expect, test } from "bun:test";
import { relative, resolve } from "node:path";

test("the gateway use cases bundle without HTTP, runtime or storage adapters", async () => {
  const src = resolve(import.meta.dir, "..");
  const { metafile } = await Bun.build({
    entrypoints: [resolve(src, "application/gateway.service.ts"), resolve(src, "application/gateway.schema.ts")],
    target: "browser",
    packages: "external",
    metafile: true,
  });
  if (!metafile) throw new Error("Missing gateway bundle metadata");

  for (const [file, input] of Object.entries(metafile.inputs)) {
    const source = relative(src, file);
    expect(source).toMatch(/^(application|domain)\//);
    for (const dependency of input.imports) {
      if (!dependency.external) continue;
      expect(source).toStartWith("application/");
      expect(dependency.path).toMatch(/^(yaml|zod|@iam\/contracts-core(\/.+)?)$/);
      expect(dependency.path).not.toMatch(/^@iam\/contracts-core\/http(\/|$)/);
    }
  }
});
