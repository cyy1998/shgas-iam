import { expect, test } from "bun:test";
import { SUBJECT_FACTS_CACHE_KEY_PREFIX } from "@backend/documents/core/user/subject-facts";
import {
  createLegacyCacheMaintenance,
  createMaintenanceInventory,
  createMaintenanceRemoval,
  createMaintenanceVerifier,
  type MaintenanceRemovalRedis,
} from "@backend/platform/runtime/maintenance";
import { captureRejection } from "@iam/test-support/assertions";

const legacyKeys = [
  ["client-cache", "cache:client:example"],
  ["client-snapshot", "client-snapshot:v1:example"],
  ["subject-access", "subject-access:v1:example"],
  ["subject-facts", "user-document:subject-facts:example"],
] as const;
const retainedKeys = [
  "client-cache:v1:client:example",
  "iam:subject-access:v1:example",
  `${SUBJECT_FACTS_CACHE_KEY_PREFIX}example`,
  "iam:unified:v1:user:example",
  "iam:custom-sso:v1:token:example",
  "iam:oidc:v1:code:example",
  "login-credential-nonce:example",
];

test.each(legacyKeys)("%s counts and removes only its own keys", async (owner, target) => {
  const keys = new Set([...legacyKeys.map(([, key]) => key), ...retainedKeys]);
  const redis: MaintenanceRemovalRedis = {
    async scan(_cursor, _match, pattern) {
      return ["0", [...keys].filter((key) => key.startsWith(pattern.slice(0, -1)))];
    },
    async unlink(...matches) {
      return matches.filter((key) => keys.delete(key)).length;
    },
  };
  const signal = new AbortController().signal;
  const [inventory] = createLegacyCacheMaintenance(redis, { mode: "inventory", owner }, signal);
  const before = await inventory?.run();
  expect(before).toEqual({ matching: 1, removed: 0, unknown: 0 });
  const [apply] = createLegacyCacheMaintenance(redis, { mode: "apply", owner }, signal);
  const after = await apply?.run();
  expect(after).toEqual({ matching: 1, removed: 1, unknown: 0 });
  expect(keys).toEqual(new Set([...legacyKeys.map(([, key]) => key), ...retainedKeys].filter((key) => key !== target)));
});

test.each(["inventory", "apply", "verify"] as const)(
  "%s advances past a page containing only excluded keys",
  async (mode) => {
    const legacy = "user-document:subject-facts:example";
    const active = `${SUBJECT_FACTS_CACHE_KEY_PREFIX}example`;
    const remaining = new Set([legacy, active]);
    const redis: MaintenanceRemovalRedis = {
      async scan(cursor) {
        if (cursor === "0") return ["42", [active]];
        if (cursor === "42") return ["0", [active, legacy]];
        throw new Error("Unexpected Redis cursor");
      },
      async unlink(...keys) {
        return keys.filter((key) => remaining.delete(key)).length;
      },
    };
    const [scope] = createLegacyCacheMaintenance(redis, { mode, owner: "subject-facts" }, new AbortController().signal);
    const report = await scope?.run();
    expect(report).toEqual({ matching: 1, removed: mode === "apply" ? 1 : 0, unknown: 0 });
    expect([...remaining]).toEqual(mode === "apply" ? [active] : [legacy, active]);
  },
);

const prefix = "user-document:subject-facts:";

test("excluded keys do not consume the maintenance page limit", async () => {
  const active = `${SUBJECT_FACTS_CACHE_KEY_PREFIX}example`;
  const legacy = `${prefix}example`;
  const { inventory } = createMaintenanceInventory(
    {
      async scan() {
        return ["0", [active, legacy]];
      },
    },
    prefix,
    { excludePrefixes: [SUBJECT_FACTS_CACHE_KEY_PREFIX] },
  );
  const page = await inventory({ limit: 1 });
  expect(page).toEqual({ nextCursor: "0", matching: 1, unknown: 0 });
});

const redis: MaintenanceRemovalRedis = {
  async scan() {
    return ["0", ["user-document:subject-facts:v2:example", "unrelated:key"]];
  },
  async unlink() {
    throw new Error("Invalid scan page must not be applied");
  },
};

test.each([createMaintenanceInventory, createMaintenanceRemoval, createMaintenanceVerifier])(
  "%p rejects malformed, unrelated and equal excluded prefixes",
  (create) => {
    for (const excluded of [`${prefix}*:`, `${prefix}v2`, "unrelated:", prefix]) {
      expect(() => create(redis, prefix, { excludePrefixes: [excluded] })).toThrow();
    }
  },
);

test("raw SCAN keys must belong to the scope before exclusions are applied", async () => {
  const options = { excludePrefixes: [SUBJECT_FACTS_CACHE_KEY_PREFIX] };
  const { inventory } = createMaintenanceInventory(redis, prefix, options);
  const { verify } = createMaintenanceVerifier(redis, prefix, options);
  const { apply } = createMaintenanceRemoval(redis, prefix, options);
  for (const operation of [inventory, verify, apply]) {
    const failure = await captureRejection(operation());
    expect(failure).toBeInstanceOf(Error);
  }
});
