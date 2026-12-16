import { expect, mock, test } from "bun:test";
import { startWorkerMaintenance } from "../bootstrap";
import { parseWorkerEnv } from "../env";
import { resolveModuleKeys } from "../modules/registry";

test.each([
  { selection: "none", runs: 0 },
  { selection: "user-document", runs: 1 },
])("session expiry only runs on consumers (enabled modules: $selection)", async ({ selection, runs }) => {
  const env = parseWorkerEnv({
    IAM_WORKER_DATABASE_URL: "postgresql://iam:password@localhost/iam",
    IAM_WORKER_REDIS_URL: "redis://localhost:6379/0",
    IAM_WORKER_ENABLED_MODULES: selection,
    IAM_WORKER_BULL_BOARD_ENABLED: "true",
  });
  const modules = [
    { key: "user-document", queueRegistrations: [], startConsumers: async () => {}, close: async () => {} },
  ];
  const cleanup = mock(async () => ({ deleted: {}, hasMore: false }));
  const enabledModuleKeys = resolveModuleKeys(env.modules.enabled, modules);
  const close = startWorkerMaintenance({ env, enabledModuleKeys, logger: { info: mock(), error: mock() }, cleanup });
  await Promise.all(close.map((stop) => stop()));
  expect(cleanup).toHaveBeenCalledTimes(runs);
});

test("logout module rejects startup without signing keys", () => {
  expect(() =>
    parseWorkerEnv({
      IAM_WORKER_DATABASE_URL: "postgresql://iam:password@localhost/iam",
      IAM_WORKER_REDIS_URL: "redis://localhost:6379/0",
      IAM_WORKER_ENABLED_MODULES: "oidc-backchannel-logout",
    }),
  ).toThrow("IAM_WORKER_OIDC_CURRENT_JWK_JSON");
});
