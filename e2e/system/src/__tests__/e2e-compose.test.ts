import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolveBuildCacheOverlays } from "../runtime/e2e-runtime.ts";

type Compose = {
  services: Record<string, { build?: Record<string, unknown>; labels?: Record<string, string> }>;
};

const compose = Bun.YAML.parse(
  readFileSync(new URL("../../docker-compose.e2e.yml", import.meta.url), "utf8"),
) as Compose;

test("labels every E2E service for exact-project isolation", () => {
  for (const service of Object.values(compose.services)) {
    expect(service.labels).toMatchObject({
      "com.shgas-iam.e2e.managed": "true",
      "com.shgas-iam.e2e.project": "${E2E_PROJECT}",
    });
  }
});

test("routes WeCom HTTPS to the stub and trusts its CA in Auth API", () => {
  expect(compose).toMatchObject({
    configs: { "e2e-stubs-ca": { file: "e2e/system/test-assets/e2e-stubs-ca.pem" } },
    services: {
      "e2e-stubs": { networks: { default: { aliases: expect.arrayContaining(["qyapi.weixin.qq.com"]) } } },
      "auth-api": {
        configs: expect.arrayContaining([{ source: "e2e-stubs-ca", target: "/etc/e2e-ca/ca.pem" }]),
        environment: { NODE_EXTRA_CA_CERTS: "/etc/e2e-ca/ca.pem" },
      },
    },
  });
});

test("keeps build cache configuration out of the base Compose file", () => {
  for (const { build } of Object.values(compose.services)) {
    if (!build) continue;
    expect(build).not.toHaveProperty("cache_from");
    expect(build).not.toHaveProperty("cache_to");
    expect(build).not.toHaveProperty("additional_contexts");
  }
});

const readOverlay = "e2e/system/docker-compose.e2e.gha-cache.yml";
const exportOverlay = "e2e/system/docker-compose.e2e.gha-cache-export.yml";

test("selects and orders the overlays for explicit GHA cache modes", () => {
  expect(resolveBuildCacheOverlays({ IAM_E2E_BUILDX_CACHE: "gha" })).toEqual([readOverlay, exportOverlay]);
  const ciCacheEnvironment = { CI: "true", ACTIONS_RESULTS_URL: "https://example.test/results" };
  expect(resolveBuildCacheOverlays({ ...ciCacheEnvironment, IAM_E2E_BUILDX_CACHE: " GHA-RO " })).toEqual([readOverlay]);
  expect(resolveBuildCacheOverlays({ ...ciCacheEnvironment, IAM_E2E_BUILDX_CACHE: "off" })).toEqual([]);
  expect(resolveBuildCacheOverlays({ ...ciCacheEnvironment, IAM_E2E_BUILDX_CACHE: "none" })).toEqual([]);
  expect(() => resolveBuildCacheOverlays({ IAM_E2E_BUILDX_CACHE: "invalid" })).toThrow("IAM_E2E_BUILDX_CACHE");
});

test.each(["ACTIONS_CACHE_URL", "ACTIONS_RESULTS_URL"])("auto-enables GHA read and write in CI with %s", (key) => {
  const cacheEnvironment = { [key]: "https://example.test/cache" };
  expect(resolveBuildCacheOverlays({ ...cacheEnvironment, CI: "true" })).toEqual([readOverlay, exportOverlay]);
  expect(resolveBuildCacheOverlays(cacheEnvironment)).toEqual([]);
  expect(resolveBuildCacheOverlays({ CI: "true" })).toEqual([]);
});
