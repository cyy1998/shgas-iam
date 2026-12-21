import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import baseConfig, { domTestOptions } from "./vitest.shared.ts";

const sharedExclude = baseConfig.test?.exclude ?? [];
const domPattern = "src/**/__tests__/**/*.dom.test.{ts,tsx}";
const isolatedDomPattern =
  /\bvi\.(?:mock|doMock|stubEnv|stubGlobal|resetModules)\s*\(|~sso\/test\/mocks\/(?:cap-widget|event-source)/;
const isolatedDomFiles = globSync(domPattern, { cwd: import.meta.dirname })
  .filter((file) => isolatedDomPattern.test(readFileSync(resolve(import.meta.dirname, file), "utf8")))
  .map((file) => file.replaceAll("\\", "/"));

export default defineConfig({
  ...baseConfig,
  test: {
    ...baseConfig.test,
    projects: [
      {
        resolve: baseConfig.resolve,
        test: {
          name: "node",
          environment: "node",
          include: ["src/**/__tests__/**/*.test.{ts,tsx}"],
          exclude: [...sharedExclude, "src/**/*.dom.test.{ts,tsx}"],
        },
      },
      {
        resolve: baseConfig.resolve,
        test: {
          name: "dom",
          ...domTestOptions,
          isolate: false,
          include: [domPattern],
          exclude: [...sharedExclude, ...isolatedDomFiles],
          setupFiles: ["./test/setup-dom.ts"],
        },
      },
      ...(isolatedDomFiles.length > 0
        ? [
            {
              resolve: baseConfig.resolve,
              test: {
                name: "dom-isolated",
                ...domTestOptions,
                isolate: true,
                include: isolatedDomFiles,
                exclude: sharedExclude,
                setupFiles: ["./test/setup-dom.ts"],
              },
            },
          ]
        : []),
    ],
  },
});
