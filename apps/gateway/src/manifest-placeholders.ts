import type { EnvMap } from "./types";

export function renderEnvPlaceholders(content: string, env: EnvMap, source = "manifest"): string {
  return content.replace(/\$\{([A-Z0-9_]+)\}/g, (_placeholder, name: string) => {
    const value = env[name];
    if (value === undefined) {
      throw new Error(`${source} references missing environment variable ${name}`);
    }
    return value;
  });
}

export function renderEnvValue(value: unknown, env: EnvMap, source: string): unknown {
  return renderEnv(value, env, source, true);
}

export function renderEnvKeysOnly(value: unknown, env: EnvMap, source: string): unknown {
  return renderEnv(value, env, source, false);
}

function renderEnv(value: unknown, env: EnvMap, source: string, renderValues: boolean): unknown {
  if (typeof value === "string") {
    return renderValues ? renderEnvPlaceholders(value, env, source) : value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => renderEnv(item, env, source, renderValues));
  }

  if (!isRecord(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      renderEnvPlaceholders(key, env, source),
      renderEnv(child, env, source, renderValues),
    ]),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
