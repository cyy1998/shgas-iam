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
  if (typeof value === "string") {
    return renderEnvPlaceholders(value, env, source);
  }

  if (Array.isArray(value)) {
    return value.map((item) => renderEnvValue(item, env, source));
  }

  if (!isRecord(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      renderEnvPlaceholders(key, env, source),
      renderEnvValue(child, env, source),
    ]),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
