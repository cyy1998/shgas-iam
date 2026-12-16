import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";

/** @template T @param {T} value @returns {Readonly<T>} */
function freeze(value) {
  for (const child of Object.values(value)) {
    if (typeof child === "object" && !Object.isFrozen(child)) freeze(child);
  }
  return Object.freeze(value);
}

export const ENTRY_DEFINITIONS = freeze({
  auth: { bundle: "dist/auth/index.js", envPrefix: "IAM_AUTH_API_", redis: true },
  admin: { bundle: "dist/admin/index.js", envPrefix: "IAM_ADMIN_API_", redis: true },
  sso: { bundle: "dist/sso/index.js", envPrefix: "IAM_SSO_API_", redis: true },
  integration: { bundle: "dist/integration/index.js", envPrefix: "IAM_INTEGRATION_API_", redis: true },
  worker: { bundle: "dist/worker/index.js", envPrefix: "IAM_WORKER_", redis: true },
  ops: {
    bundle: "dist/ops/index.js",
    envPrefix: "IAM_OPS_",
    redis: true,
    migrationsFolderEnv: "IAM_OPS_MIGRATIONS_FOLDER",
  },
  gateway: { bundle: "src/main.ts", envPrefix: "IAM_GATEWAY_", redis: false },
});

const allRoles = Object.keys(ENTRY_DEFINITIONS);
const activeKid = "IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID";
const clientSsoVersionSuffix = "CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION";
const activeVersion = "IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION";

export const STRUCTURAL_CONTRACTS = freeze({
  databaseUrl: {
    roles: allRoles,
    targetEnvSuffix: "DATABASE_URL",
    companionSchemaEnvs: [],
    fileInputs: ["IAM_DB_PASSWORD_FILE"],
    plainInputs: ["IAM_DB_HOST", "IAM_DB_PORT", "IAM_DB_NAME", "IAM_DB_USER", "IAM_DB_PASSWORD"],
    assemble: assembleDatabaseUrl,
  },
  redisUrl: {
    roles: allRoles.filter((role) => ENTRY_DEFINITIONS[role].redis),
    targetEnvSuffix: "REDIS_URL",
    companionSchemaEnvs: [],
    fileInputs: ["IAM_REDIS_PASSWORD_FILE"],
    plainInputs: [
      "IAM_REDIS_HOST",
      "IAM_REDIS_PORT",
      "IAM_REDIS_DB",
      "IAM_REDIS_USERNAME",
      "IAM_REDIS_PASSWORD",
      "IAM_REDIS_TLS",
    ],
    assemble: assembleRedisUrl,
  },
  oidcCurrentJwk: {
    roles: ["sso"],
    targetEnv: "IAM_SSO_API_OIDC_CURRENT_JWK_JSON",
    companionSchemaEnvs: [],
    fileInputs: ["IAM_OIDC_PRIVATE_KEY_FILE"],
    plainInputs: ["IAM_SSO_API_OIDC_CURRENT_KID"],
    assemble: assembleOidcJwk,
  },
  oidcPreviousJwk: {
    roles: ["sso"],
    targetEnv: "IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON",
    companionSchemaEnvs: [],
    fileInputs: ["IAM_OIDC_PREVIOUS_PRIVATE_KEY_FILE"],
    plainInputs: ["IAM_SSO_API_OIDC_PREVIOUS_KID"],
    assemble: assembleOidcJwk,
  },
  workerOidcCurrentJwk: {
    roles: ["worker"],
    targetEnv: "IAM_WORKER_OIDC_CURRENT_JWK_JSON",
    companionSchemaEnvs: [],
    fileInputs: ["IAM_OIDC_PRIVATE_KEY_FILE"],
    plainInputs: ["IAM_WORKER_OIDC_CURRENT_KID"],
    assemble: assembleOidcJwk,
  },
  workerOidcPreviousJwk: {
    roles: ["worker"],
    targetEnv: "IAM_WORKER_OIDC_PREVIOUS_JWK_JSON",
    companionSchemaEnvs: [],
    fileInputs: ["IAM_OIDC_PREVIOUS_PRIVATE_KEY_FILE"],
    plainInputs: ["IAM_WORKER_OIDC_PREVIOUS_KID"],
    assemble: assembleOidcJwk,
  },
  clientSsoSecretPeppers: {
    roles: ["sso", "admin", "ops"],
    targetEnvSuffix: "CLIENT_SSO_SECRET_PEPPERS_JSON",
    companionSchemaEnvSuffixes: [clientSsoVersionSuffix],
    activeVersionSuffix: clientSsoVersionSuffix,
    fileInputs: ["IAM_CLIENT_SSO_SECRET_PEPPER_FILE", "IAM_CLIENT_SSO_SECRET_PREVIOUS_PEPPER_FILE"],
    plainInputs: ["IAM_CLIENT_SSO_SECRET_PREVIOUS_KEY_VERSION"],
    defaultVersion: "v1",
    assemble: assembleHexKeys,
  },
  sm2PrivateKeys: {
    roles: ["auth"],
    targetEnv: "IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON",
    companionSchemaEnvs: [activeKid],
    fileInputs: ["IAM_LOGIN_SM2_PRIVATE_KEY_FILE", "IAM_LOGIN_SM2_PREVIOUS_PRIVATE_KEY_FILE"],
    plainInputs: [activeKid, "IAM_LOGIN_SM2_PREVIOUS_KID"],
    assemble: assembleHexKeys,
  },
  smsOtpPeppers: {
    roles: ["auth"],
    targetEnv: "IAM_AUTH_API_SMS_OTP_PEPPERS_JSON",
    companionSchemaEnvs: [activeVersion],
    fileInputs: ["IAM_SMS_OTP_PEPPER_FILE", "IAM_SMS_OTP_PREVIOUS_PEPPER_FILE"],
    plainInputs: [activeVersion, "IAM_SMS_OTP_PREVIOUS_KEY_VERSION"],
    defaultVersion: "v1",
    assemble: assembleHexKeys,
  },
});

const contracts = Object.values(STRUCTURAL_CONTRACTS);
export const STRUCTURAL_FILE_VARS = new Set(contracts.flatMap(({ fileInputs }) => fileInputs));

export class SecretEnvError extends Error {
  constructor(message) {
    super(`[secrets] ${message}`);
    this.name = "SecretEnvError";
  }
}

export function resolveEntryDefinition(role) {
  if (!Object.hasOwn(ENTRY_DEFINITIONS, role)) throw new SecretEnvError(`未知入口角色 ${role}`);
  return ENTRY_DEFINITIONS[role];
}

export function stripOneTrailingLineEnding(content) {
  return content.startsWith("-----BEGIN ") ? content : content.replace(/\r?\n$/u, "");
}

function requireInput(env, name) {
  if (!env[name]) throw new SecretEnvError(`缺少必填输入 ${name}`);
  return env[name];
}

function requireNonBlank(env, name) {
  const value = requireInput(env, name);
  if (!value.trim()) throw new SecretEnvError(`${name} 不能为空白`);
  return value;
}

function requireHost(env, name) {
  const value = requireInput(env, name);
  if (
    !/^\[[0-9a-fA-F:.]+\]$|^[A-Za-z0-9_.-]+$/u.test(value) ||
    value === "." ||
    value === ".." ||
    value.startsWith(".") ||
    value.endsWith(".")
  ) {
    throw new SecretEnvError(`${name} 不是合法主机名或 IP`);
  }
  return value;
}

function requirePort(env, name) {
  const value = requireInput(env, name);
  if (!/^[1-9]\d{0,4}$/u.test(value) || Number(value) > 65535) {
    throw new SecretEnvError(`${name} 必须是 1-65535 端口`);
  }
  return value;
}

function requireNonNegativeInt(env, name) {
  const value = requireInput(env, name);
  if (!/^\d+$/u.test(value)) throw new SecretEnvError(`${name} 必须是非负整数`);
  return value;
}

function forbidConflict(env, target, input) {
  if (env[target]) throw new SecretEnvError(`${target} 与 ${input} 同时出现，二者互斥`);
}

function readSecret(env, name, readFile) {
  const path = requireInput(env, name);
  forbidConflict(env, name.slice(0, -"_FILE".length), name);
  try {
    return stripOneTrailingLineEnding(readFile(path, "utf8"));
  } catch (error) {
    throw new SecretEnvError(`无法读取 ${name} 指向的文件 ${path} (${error.code ?? "unknown"})`);
  }
}

function urlInput(contract, target, env) {
  const input = [...contract.plainInputs, ...contract.fileInputs].find((key) => env[key]);
  if (input) forbidConflict(env, target, input);
  return input;
}

function assembleDatabaseUrl(contract, target, env, readFile) {
  if (!urlInput(contract, target, env)) return;
  const [host, port, database, user, password] = contract.plainInputs;
  const [file] = contract.fileInputs;
  const name = requireInput(env, database);
  // postgres.js uses the URL pathname verbatim. Reject names that change during URL parsing.
  if (encodeURIComponent(name) !== name || name === "." || name === "..") {
    throw new SecretEnvError(`${database} 含 URL 保留字符`);
  }
  const secret = env[file] ? readSecret(env, file, readFile) : requireInput(env, password);
  if (!secret.trim()) throw new SecretEnvError(`${env[file] ? file : password} 密码不能为空`);
  const credentials = `${encodeURIComponent(requireInput(env, user))}:${encodeURIComponent(secret)}`;
  env[target] = `postgresql://${credentials}@${requireHost(env, host)}:${requirePort(env, port)}/${name}`;
}

function assembleRedisUrl(contract, target, env, readFile) {
  const input = urlInput(contract, target, env);
  if (!input) return;
  const [host, port, db, username, password, tls] = contract.plainInputs;
  const [file] = contract.fileInputs;
  if (!env[host]) throw new SecretEnvError(`${input} 需要 ${host}`);
  const flag = env[tls] || "false";
  if (!["true", "1", "false", "0"].includes(flag)) {
    throw new SecretEnvError(`${tls} 必须是 true、1、false 或 0`);
  }
  const protocol = flag === "true" || flag === "1" ? "rediss" : "redis";
  const secret = env[file] ? readSecret(env, file, readFile) : env[password];
  if (env[file] && !secret.trim()) throw new SecretEnvError(`${file} 密码不能为空`);
  const credentials =
    env[username] || secret ? `${encodeURIComponent(env[username] || "")}:${encodeURIComponent(secret || "")}@` : "";
  env[target] =
    `${protocol}://${credentials}${requireHost(env, host)}:${requirePort(env, port)}/${requireNonNegativeInt(env, db)}`;
}

function assembleOidcJwk(contract, target, env, readFile, definition) {
  const [file] = contract.fileInputs;
  const [kidName] = contract.plainInputs;
  if (!env[file] && !env[kidName]) return;
  forbidConflict(env, target, env[file] ? file : kidName);
  const kid = requireNonBlank(env, kidName);
  const currentKidName = `${definition.envPrefix}OIDC_CURRENT_KID`;
  if (kidName !== currentKidName && kid === requireNonBlank(env, currentKidName)) {
    throw new SecretEnvError(`${kidName} 不得与现役 kid 相同`);
  }
  const pem = readSecret(env, file, readFile);
  let jwk;
  try {
    jwk = createPrivateKey(pem).export({ format: "jwk" });
  } catch {
    throw new SecretEnvError(`${file} 不是可解析的 RSA PEM 私钥`);
  }
  if (jwk.kty !== "RSA") throw new SecretEnvError(`${file} 必须是 RSA 私钥`);
  env[target] = JSON.stringify({ ...jwk, kid, alg: "RS256", use: "sig" });
}

function assembleHexKeys(contract, target, env, readFile, definition) {
  const [file, previousFile] = contract.fileInputs;
  const activeVersionEnv = contract.activeVersionSuffix
    ? definition.envPrefix + contract.activeVersionSuffix
    : contract.plainInputs[0];
  const previousVersion = contract.plainInputs.at(-1);
  if (!env[file] && !env[previousFile] && !env[previousVersion]) return;
  requireInput(env, file);
  forbidConflict(env, target, file);
  const active = env[activeVersionEnv]
    ? requireNonBlank(env, activeVersionEnv)
    : contract.defaultVersion || requireNonBlank(env, activeVersionEnv);
  const previous = env[previousVersion] ? requireNonBlank(env, previousVersion) : undefined;
  if (Boolean(env[previousFile]) !== Boolean(previous)) {
    throw new SecretEnvError(`${previousFile} 与 ${previousVersion} 必须成对提供`);
  }
  if (previous === active) throw new SecretEnvError(`${previousVersion} 不得与 ${activeVersionEnv} 相同`);

  function hex(name) {
    const value = readSecret(env, name, readFile);
    if (!/^[0-9a-f]{64}$/iu.test(value)) throw new SecretEnvError(`${name} 必须是 64 位十六进制字符串`);
    return value.toLowerCase();
  }
  const keys = { [active]: hex(file), ...(previous ? { [previous]: hex(previousFile) } : {}) };
  env[activeVersionEnv] = active;
  env[target] = JSON.stringify(keys);
}

export function applyFileBackedEnv(env = process.env, readFile = readFileSync, allowedPrefixes = ["IAM_"]) {
  for (const name of Object.keys(env)) {
    if (
      !env[name] ||
      !allowedPrefixes.some((prefix) => name.startsWith(prefix)) ||
      !name.endsWith("_FILE") ||
      STRUCTURAL_FILE_VARS.has(name)
    ) {
      continue;
    }
    env[name.slice(0, -"_FILE".length)] = readSecret(env, name, readFile);
  }
}

export function assembleEntryEnv(role, env = process.env, readFile = readFileSync) {
  const definition = resolveEntryDefinition(role);
  for (const contract of contracts) {
    if (!contract.roles.includes(role)) continue;
    const target = contract.targetEnv ?? definition.envPrefix + contract.targetEnvSuffix;
    contract.assemble(contract, target, env, readFile, definition);
  }
  const allowedPrefixes = role === "ops" ? [definition.envPrefix, "IAM_INITIAL_"] : [definition.envPrefix];
  applyFileBackedEnv(env, readFile, allowedPrefixes);
}

export function prepareArgvForBundle(argv, target, consumed) {
  argv.splice(1, 1 + consumed, target);
  return argv;
}
