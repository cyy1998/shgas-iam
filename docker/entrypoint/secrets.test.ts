import { afterAll, describe, expect, test } from "bun:test";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyFileBackedEnv, assembleEntryEnv, prepareArgvForBundle, SecretEnvError } from "./secrets.mjs";

const dir = mkdtempSync(join(tmpdir(), "iam entrypoint-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string, contents: string) {
  const path = join(dir, name);
  writeFileSync(path, contents);
  return path;
}

type Env = Record<string, string | undefined>;
function assembled(role: string, input: Env) {
  const env = { ...input };
  assembleEntryEnv(role, env);
  return env;
}

const db = {
  IAM_DB_HOST: "db",
  IAM_DB_PORT: "5432",
  IAM_DB_USER: "app user",
  IAM_DB_NAME: "iam",
  IAM_DB_PASSWORD: "p@ss/#",
};
const redis = { IAM_REDIS_HOST: "cache", IAM_REDIS_PORT: "6379", IAM_REDIS_DB: "0" };
const roles = {
  auth: "IAM_AUTH_API_",
  admin: "IAM_ADMIN_API_",
  sso: "IAM_SSO_API_",
  integration: "IAM_INTEGRATION_API_",
  worker: "IAM_WORKER_",
  ops: "IAM_OPS_",
  gateway: "IAM_GATEWAY_",
};

for (const [role, prefix] of Object.entries(roles)) {
  test(`${role} only sets its own URLs`, () => {
    const input = { ...db, ...redis };
    expect(assembled(role, input)).toEqual({
      ...input,
      [`${prefix}DATABASE_URL`]: "postgresql://app%20user:p%40ss%2F%23@db:5432/iam",
      ...(role === "gateway" ? {} : { [`${prefix}REDIS_URL`]: "redis://cache:6379/0" }),
    });
  });

  test(`${role} ignores unrelated structural files and keeps direct inputs`, () => {
    const input = {
      [`${prefix}DATABASE_URL`]: "postgresql://direct",
      [`${prefix}REDIS_URL`]: "rediss://direct",
      IAM_DB_HOST: "",
      IAM_DB_PASSWORD_FILE: "",
      IAM_REDIS_HOST: "",
      IAM_REDIS_PASSWORD_FILE: "",
      IAM_AUTH_API_SMS_OTP_PEPPERS_JSON: "peppers",
      IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID: "active",
      IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON: "keys",
      IAM_SSO_API_OIDC_CURRENT_JWK_JSON: "current",
      IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON: "previous",
      IAM_WORKER_OIDC_CURRENT_JWK_JSON: "worker-current",
      IAM_WORKER_OIDC_PREVIOUS_JWK_JSON: "worker-previous",
      IAM_SSO_API_CLIENT_SSO_SECRET_PEPPERS_JSON: "direct-sso",
      IAM_ADMIN_API_CLIENT_SSO_SECRET_PEPPERS_JSON: "direct-admin",
      IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON: "direct-ops",
      ...(["sso", "admin", "ops"].includes(role)
        ? {}
        : {
            IAM_CLIENT_SSO_SECRET_PEPPER_FILE: "missing",
            IAM_CLIENT_SSO_SECRET_PREVIOUS_PEPPER_FILE: "missing",
          }),
      ...(role === "sso" || role === "worker"
        ? {}
        : { IAM_OIDC_PRIVATE_KEY_FILE: "missing", IAM_OIDC_PREVIOUS_PRIVATE_KEY_FILE: "missing" }),
      ...(role === "auth"
        ? {}
        : {
            IAM_LOGIN_SM2_PRIVATE_KEY_FILE: "missing",
            IAM_LOGIN_SM2_PREVIOUS_PRIVATE_KEY_FILE: "missing",
            IAM_SMS_OTP_PEPPER_FILE: "missing",
            IAM_SMS_OTP_PREVIOUS_PEPPER_FILE: "missing",
          }),
    };
    expect(assembled(role, input)).toEqual(input);
  });
}

describe("single-field secrets", () => {
  test("ignores empty file inputs, preserves PEM, spaces and all but one trailing newline", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n";
    const env: Env = {
      IAM_INITIAL_ADMIN_PASSWORD: "",
      IAM_INITIAL_ADMIN_PASSWORD_FILE: file("password", " pass \r\n"),
      IAM_GATEWAY_APISIX_ADMIN_KEY_FILE: file("key", "key\n\n"),
      IAM_CERT_FILE: file("cert", pem),
      IAM_WORKER_OIDC_CURRENT_JWK_JSON_FILE: "",
      OTHER_FILE: "missing",
      IAM_DB_PASSWORD_FILE: "missing",
    };
    applyFileBackedEnv(env);
    expect(env.IAM_INITIAL_ADMIN_PASSWORD).toBe(" pass ");
    expect(env.IAM_GATEWAY_APISIX_ADMIN_KEY).toBe("key\n");
    expect(env.IAM_CERT).toBe(pem);
    expect(env.IAM_WORKER_OIDC_CURRENT_JWK_JSON).toBeUndefined();
    expect(env.OTHER).toBeUndefined();
    expect(env.IAM_DB_PASSWORD).toBeUndefined();
  });

  test("rejects conflicts before reading, and identifies missing files", () => {
    expect(() => applyFileBackedEnv({ IAM_FOO: "direct", IAM_FOO_FILE: "missing" })).toThrow(/IAM_FOO .*IAM_FOO_FILE/);
    expect(() => applyFileBackedEnv({ IAM_FOO_FILE: "missing" })).toThrow(/IAM_FOO_FILE.*missing/);
  });

  test("isolates single-field *_FILE variables by role prefix and allows IAM_INITIAL_* only for ops", () => {
    const capFile = file("cap", "cap-secret\n");
    const initFile = file("init", "init-secret\n");
    const workerEnv = assembled("worker", {
      IAM_AUTH_API_CAP_SECRET_FILE: capFile,
      IAM_INITIAL_ADMIN_PASSWORD_FILE: initFile,
      IAM_WORKER_OIDC_CURRENT_JWK_JSON_FILE: file("jwk", "worker-key\n"),
    });
    expect(workerEnv.IAM_AUTH_API_CAP_SECRET).toBeUndefined();
    expect(workerEnv.IAM_INITIAL_ADMIN_PASSWORD).toBeUndefined();
    expect(workerEnv.IAM_WORKER_OIDC_CURRENT_JWK_JSON).toBe("worker-key");

    const opsEnv = assembled("ops", {
      IAM_AUTH_API_CAP_SECRET_FILE: "missing",
      IAM_INITIAL_ADMIN_PASSWORD_FILE: initFile,
    });
    expect(opsEnv.IAM_AUTH_API_CAP_SECRET).toBeUndefined();
    expect(opsEnv.IAM_INITIAL_ADMIN_PASSWORD).toBe("init-secret");
  });
});

describe("database", () => {
  test("ignores empty plain or file values and preserves significant password whitespace", () => {
    expect(
      assembled("ops", {
        ...db,
        IAM_OPS_DATABASE_URL: "",
        IAM_DB_PASSWORD: "",
        IAM_DB_PASSWORD_FILE: file("db", " p \n"),
      }).IAM_OPS_DATABASE_URL,
    ).toBe("postgresql://app%20user:%20p%20@db:5432/iam");
    expect(assembled("ops", { ...db, IAM_DB_PASSWORD_FILE: "" }).IAM_OPS_DATABASE_URL).toContain("p%40ss");
    expect(() => assembled("ops", { ...db, IAM_DB_PASSWORD_FILE: "missing" })).toThrow(
      /IAM_DB_PASSWORD .*IAM_DB_PASSWORD_FILE/,
    );
    expect(() => assembled("ops", { IAM_DB_HOST: "db" })).toThrow(SecretEnvError);
  });

  test("rejects empty and whitespace-only passwords and URL-unsafe database names", () => {
    for (const password of ["", " ", "\t\r\n"]) {
      expect(() => assembled("worker", { ...db, IAM_DB_PASSWORD: password })).toThrow(SecretEnvError);
      expect(() =>
        assembled("worker", { ...db, IAM_DB_PASSWORD: "", IAM_DB_PASSWORD_FILE: file("blank", password) }),
      ).toThrow(SecretEnvError);
    }
    for (const name of ["iam#prod", "iam?x", "iam/other", "%61", "iam db", ".."]) {
      expect(() => assembled("auth", { ...db, IAM_DB_NAME: name })).toThrow("IAM_DB_NAME");
    }
  });

  test("identifies the actual split input conflicting with a direct URL", () => {
    for (const key of [...Object.keys(db), "IAM_DB_PASSWORD_FILE"]) {
      expect(() => assembled("ops", { IAM_OPS_DATABASE_URL: "direct", [key]: "value" })).toThrow(`${key} `);
    }
  });

  test("rejects unsafe host or port injection and accepts bracketed IPv6", () => {
    expect(assembled("auth", { ...db, IAM_DB_HOST: "[::1]" }).IAM_AUTH_API_DATABASE_URL).toContain("@[::1]:5432/iam");
    for (const host of ["attacker.com:5432/evil?", "u@host", "host/path", "host name", "..", ".host"]) {
      expect(() => assembled("auth", { ...db, IAM_DB_HOST: host })).toThrow("IAM_DB_HOST");
    }
    for (const port of ["0", "65536", "5432/other?sslmode=disable#", "abc"]) {
      expect(() => assembled("auth", { ...db, IAM_DB_PORT: port })).toThrow("IAM_DB_PORT");
    }
  });
});

describe("Redis", () => {
  test("accepts only the specified TLS flags and encodes ACL credentials", () => {
    for (const flag of [undefined, "", "0", "false", "true", "1"]) {
      const env = assembled("worker", {
        ...redis,
        IAM_REDIS_TLS: flag,
        IAM_REDIS_USERNAME: "user@host",
        IAM_REDIS_PASSWORD_FILE: file("redis", "p:/\r\n"),
      });
      const protocol = flag === "true" || flag === "1" ? "rediss" : "redis";
      expect(env.IAM_WORKER_REDIS_URL).toBe(`${protocol}://user%40host:p%3A%2F@cache:6379/0`);
    }
    expect(() => assembled("worker", { ...redis, IAM_REDIS_TLS: "yes" })).toThrow(SecretEnvError);
    expect(() =>
      assembled("worker", { ...redis, IAM_REDIS_PASSWORD: "x", IAM_REDIS_PASSWORD_FILE: "missing" }),
    ).toThrow(/IAM_REDIS_PASSWORD .*IAM_REDIS_PASSWORD_FILE/);
    expect(() => assembled("worker", { ...redis, IAM_WORKER_REDIS_URL: "direct" })).toThrow("IAM_REDIS_HOST");
    expect(() => assembled("worker", { ...redis, IAM_REDIS_DB: "" })).toThrow("IAM_REDIS_DB");
  });

  test("requires a host for every other Redis input, except for gateway", () => {
    for (const key of ["PORT", "DB", "USERNAME", "PASSWORD", "PASSWORD_FILE", "TLS"]) {
      for (const host of [undefined, ""]) {
        const input = { IAM_REDIS_HOST: host, [`IAM_REDIS_${key}`]: "orphan" };
        expect(() => assembled("ops", input)).toThrow("IAM_REDIS_HOST");
        expect(assembled("gateway", input)).toEqual(input);
      }
    }
  });

  test("rejects blank Redis password files and invalid host, port or db components", () => {
    for (const content of ["", "\n", "  \r\n"]) {
      expect(() => assembled("worker", { ...redis, IAM_REDIS_PASSWORD_FILE: file("redis-blank", content) })).toThrow(
        "IAM_REDIS_PASSWORD_FILE",
      );
    }
    for (const host of ["other@evil.host", "host:6379/1", "host?x=1", "bad host"]) {
      expect(() => assembled("worker", { ...redis, IAM_REDIS_HOST: host })).toThrow("IAM_REDIS_HOST");
    }
    for (const port of ["0", "70000", "6379/2"]) {
      expect(() => assembled("worker", { ...redis, IAM_REDIS_PORT: port })).toThrow("IAM_REDIS_PORT");
    }
    for (const dbIndex of ["-1", "0?x=1", "abc"]) {
      expect(() => assembled("worker", { ...redis, IAM_REDIS_DB: dbIndex })).toThrow("IAM_REDIS_DB");
    }
  });
});

describe("OIDC signing keys", () => {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const oldRsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const current = {
    IAM_OIDC_PRIVATE_KEY_FILE: file("current.pem", rsa.export({ type: "pkcs8", format: "pem" }).toString()),
    IAM_SSO_API_OIDC_CURRENT_KID: "new",
  };
  const previous = {
    IAM_OIDC_PREVIOUS_PRIVATE_KEY_FILE: file(
      "previous.pem",
      oldRsa.export({ type: "pkcs1", format: "pem" }).toString(),
    ),
    IAM_SSO_API_OIDC_PREVIOUS_KID: "old",
  };

  test("exports usable RSA JWKs with explicit metadata in both slots", () => {
    expect(assembled("sso", current).IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON).toBeUndefined();
    const env = assembled("sso", { ...current, ...previous });
    for (const [value, kid, original] of [
      [env.IAM_SSO_API_OIDC_CURRENT_JWK_JSON, "new", rsa],
      [env.IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON, "old", oldRsa],
    ] as const) {
      const key = JSON.parse(value ?? "{}");
      expect(key).toMatchObject({ kty: "RSA", kid, use: "sig", alg: "RS256" });
      expect(createPrivateKey({ key, format: "jwk" }).equals(original)).toBe(true);
    }
  });

  test("worker keys use the worker kid pair independently of SSO", () => {
    const input = {
      ...current,
      ...previous,
      IAM_WORKER_OIDC_CURRENT_KID: "worker",
      IAM_WORKER_OIDC_PREVIOUS_KID: current.IAM_SSO_API_OIDC_CURRENT_KID,
    };
    const env = assembled("worker", input);
    expect(env.IAM_SSO_API_OIDC_CURRENT_JWK_JSON).toBeUndefined();
    expect(env.IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON).toBeUndefined();
    for (const [value, kid, original] of [
      [env.IAM_WORKER_OIDC_CURRENT_JWK_JSON, "worker", rsa],
      [env.IAM_WORKER_OIDC_PREVIOUS_JWK_JSON, "new", oldRsa],
    ] as const) {
      const key = JSON.parse(value ?? "{}");
      expect(key).toMatchObject({ kty: "RSA", kid, use: "sig", alg: "RS256" });
      expect(createPrivateKey({ key, format: "jwk" }).equals(original)).toBe(true);
    }
    for (const invalid of [
      { IAM_WORKER_OIDC_PREVIOUS_KID: "worker" },
      { IAM_WORKER_OIDC_CURRENT_KID: "" },
      { IAM_OIDC_PREVIOUS_PRIVATE_KEY_FILE: "" },
      { IAM_WORKER_OIDC_CURRENT_JWK_JSON: "direct" },
      { IAM_WORKER_OIDC_PREVIOUS_JWK_JSON: "direct" },
    ])
      expect(() => assembled("worker", { ...input, ...invalid })).toThrow(SecretEnvError);
  });

  test("rejects unpaired, duplicate, conflicting, malformed and non-RSA inputs", () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    const ecFile = file("ec.pem", ec.export({ type: "pkcs8", format: "pem" }).toString());
    for (const input of [
      { ...current, IAM_OIDC_PRIVATE_KEY_FILE: "" },
      { ...current, IAM_SSO_API_OIDC_CURRENT_KID: "" },
      { ...current, IAM_SSO_API_OIDC_CURRENT_KID: "   " },
      previous,
      { ...current, ...previous, IAM_OIDC_PREVIOUS_PRIVATE_KEY_FILE: "" },
      { ...current, ...previous, IAM_SSO_API_OIDC_PREVIOUS_KID: "" },
      { ...current, ...previous, IAM_SSO_API_OIDC_PREVIOUS_KID: "new" },
      { ...current, IAM_OIDC_PRIVATE_KEY: "direct" },
      { ...current, IAM_SSO_API_OIDC_CURRENT_JWK_JSON: "direct" },
      { ...current, ...previous, IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON: "direct" },
      { ...current, IAM_OIDC_PRIVATE_KEY_FILE: file("bad.pem", "invalid") },
      { ...current, IAM_OIDC_PRIVATE_KEY_FILE: ecFile },
      { ...current, ...previous, IAM_OIDC_PREVIOUS_PRIVATE_KEY_FILE: ecFile },
    ])
      expect(() => assembled("sso", input)).toThrow(SecretEnvError);
    expect(() =>
      assembled("sso", { IAM_SSO_API_OIDC_CURRENT_JWK_JSON: "direct", IAM_SSO_API_OIDC_CURRENT_KID: "new" }),
    ).toThrow(/IAM_SSO_API_OIDC_CURRENT_JWK_JSON .*IAM_SSO_API_OIDC_CURRENT_KID/);
  });
});

for (const [role, name, activeFile, version, previousFile, previousVersion, target] of [
  [
    "auth",
    "SM2",
    "IAM_LOGIN_SM2_PRIVATE_KEY_FILE",
    "IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID",
    "IAM_LOGIN_SM2_PREVIOUS_PRIVATE_KEY_FILE",
    "IAM_LOGIN_SM2_PREVIOUS_KID",
    "IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON",
  ],
  [
    "auth",
    "SMS",
    "IAM_SMS_OTP_PEPPER_FILE",
    "IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION",
    "IAM_SMS_OTP_PREVIOUS_PEPPER_FILE",
    "IAM_SMS_OTP_PREVIOUS_KEY_VERSION",
    "IAM_AUTH_API_SMS_OTP_PEPPERS_JSON",
  ],
  ...(["sso", "admin", "ops"] as const).map(
    (role) =>
      [
        role,
        `${role} client SSO`,
        "IAM_CLIENT_SSO_SECRET_PEPPER_FILE",
        `${roles[role]}CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION`,
        "IAM_CLIENT_SSO_SECRET_PREVIOUS_PEPPER_FILE",
        "IAM_CLIENT_SSO_SECRET_PREVIOUS_KEY_VERSION",
        `${roles[role]}CLIENT_SSO_SECRET_PEPPERS_JSON`,
      ] as const,
  ),
] as const) {
  const active = { [activeFile]: file(`${name}.active`, `${"A".repeat(64)}\n`), [version]: "v2" };
  const both = { ...active, [previousFile]: file(`${name}.previous`, "B".repeat(64)), [previousVersion]: "v1" };
  test(`${name} validates and rotates two hex secrets`, () => {
    expect(JSON.parse(assembled(role, active)[target] ?? "{}")).toEqual({ v2: "a".repeat(64) });
    expect(JSON.parse(assembled(role, both)[target] ?? "{}")).toEqual({ v2: "a".repeat(64), v1: "b".repeat(64) });
    for (const invalid of [
      { [activeFile]: "" },
      { [previousFile]: "" },
      { [previousVersion]: "" },
      { [previousVersion]: "v2" },
      { [activeFile]: file(`${name}.short`, "abc") },
      { [previousFile]: file(`${name}.bad`, "z".repeat(64)) },
      { [target]: "direct" },
      { [activeFile.slice(0, -5)]: "plain" },
      { [previousFile.slice(0, -5)]: "plain" },
    ])
      expect(() => assembled(role, { ...both, ...invalid })).toThrow(SecretEnvError);
  });

  test(`${name} applies its active version policy`, () => {
    for (const value of [undefined, ""]) {
      const input = { ...active, [version]: value };
      if (name === "SM2") expect(() => assembled(role, input)).toThrow(SecretEnvError);
      else {
        const env = assembled(role, input);
        expect(env[version]).toBe("v1");
        expect(JSON.parse(env[target] ?? "{}")).toEqual({ v1: "a".repeat(64) });
      }
    }
  });
}

describe("Bun entrypoint", () => {
  const entrypoint = join(dir, "entrypoint.mjs");
  for (const name of ["entrypoint.mjs", "secrets.mjs", "ops"])
    copyFileSync(join(import.meta.dirname, name), join(dir, name));
  mkdirSync(join(dir, "dist/ops"), { recursive: true });
  file(
    "dist/ops/index.js",
    "console.log(JSON.stringify([process.env.IAM_OPS_MIGRATIONS_FOLDER, ...process.argv.slice(2)]))",
  );
  const run = (args: string[], env: Env = {}) =>
    Bun.spawnSync([process.execPath, "--no-env-file", entrypoint, ...args], { env });

  if (process.platform !== "win32") {
    test("the POSIX shim preserves the ops role and ignores local .env files", () => {
      file(".env", "IAM_OPS_MIGRATIONS_FOLDER=/unexpected\n");
      const result = Bun.spawnSync(["sh", "./ops", "db", "migrate"], { cwd: dir, env: { PATH: process.env.PATH } });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual([join(dir, "migrations"), "db", "migrate"]);
    });
  }

  test("rejects missing roles, bundle paths and prototype names with usage status", () => {
    for (const args of [[], ["dist/ops/index.js"], ["constructor"], ["invalid"]]) expect(run(args).exitCode).toBe(2);
    expect(run(["ops"], { IAM_DB_HOST: "db" }).exitCode).toBe(1);
  });

  test("rewrites argv in place, preserves subcommands and defaults only missing or empty migrations paths", () => {
    const argv = ["bun", "entrypoint.mjs", "ops", "db", "migrate"];
    prepareArgvForBundle(argv, "bundle", 1);
    expect(argv).toEqual(["bun", "bundle", "db", "migrate"]);
    for (const path of [undefined, "", "/custom"]) {
      const result = run(["ops", "seed", "--input", "a b"], { IAM_OPS_MIGRATIONS_FOLDER: path });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual([path || join(dir, "migrations"), "seed", "--input", "a b"]);
    }
  });
});
