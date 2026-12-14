import { stableStringify } from "./normalize";
import { getDefinition, getResourceId } from "./resources";
import type { IgnoredChange, LoadedManifest, ManifestObject, TrafficConflict } from "./types";

export function findTrafficConflicts(manifest: LoadedManifest, ignored: readonly IgnoredChange[]): TrafficConflict[] {
  const conflicts: TrafficConflict[] = [];

  function compare<T>(
    kind: TrafficConflict["kind"],
    extract: (resource: ManifestObject) => T,
    overlaps: (left: T, right: T) => boolean,
  ) {
    const definition = getDefinition(kind);
    const desired = new Map<string, T>();
    for (const resource of manifest.resources[kind]) {
      const id = getResourceId(definition, resource);
      if (id) desired.set(id, extract(resource));
    }
    if (!desired.size) return;
    for (const entry of ignored) {
      if (entry.kind !== kind || entry.reason === "unreadable" || !entry.remote) continue;
      const remote = extract(entry.remote);
      for (const [id, rule] of desired) {
        if (overlaps(rule, remote)) {
          conflicts.push({
            kind,
            id,
            conflictingId: entry.id,
            owner: entry.reason,
            reason: kind === "routes" ? "route_overlap" : "sni_overlap",
          });
        }
      }
    }
  }

  compare("routes", routeRule, routesOverlap);
  compare("ssls", snis, (left, right) => left.some((name) => right.includes(name)));
  return conflicts.sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id) || a.conflictingId.localeCompare(b.conflictingId),
  );
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function snis(resource: ManifestObject) {
  const names = strings(resource.snis);
  if (typeof resource.sni === "string") names.push(resource.sni);
  return names.map((name) => name.trim().toLowerCase()).filter(Boolean);
}

function routeRule(resource: ManifestObject) {
  const uris = strings(resource.uris)
    .map((uri) => uri.trim())
    .filter(Boolean);
  if (!uris.length && typeof resource.uri === "string" && resource.uri.trim()) uris.push(resource.uri.trim());
  const hosts = strings(resource.hosts);
  if (typeof resource.host === "string") hosts.push(resource.host);
  const extraVars: string[] = [];
  for (const tuple of Array.isArray(resource.vars) ? resource.vars : []) {
    if (
      Array.isArray(tuple) &&
      tuple.length === 3 &&
      (tuple[0] === "http_host" || tuple[0] === "host") &&
      tuple[1] === "==" &&
      typeof tuple[2] === "string"
    ) {
      hosts.push(tuple[2]);
    } else {
      extraVars.push(stableStringify(tuple));
    }
  }
  const normalizedHosts = hosts.map(parseHost).filter((host) => host.name.length > 0);
  const methods = strings(resource.methods).map((method) => method.toUpperCase());
  return {
    uris,
    hosts: normalizedHosts.length ? normalizedHosts : null,
    methods: methods.length ? methods : null,
    extraVars: extraVars.length ? stableStringify(extraVars.sort()) : null,
  };
}

function parseHost(host: string) {
  const value = host.trim().toLowerCase();
  const port = /:(\d+)$/.exec(value);
  return { name: port ? value.slice(0, port.index) : value, port: port?.[1] };
}

function hostsOverlap(a: ReturnType<typeof parseHost>, b: ReturnType<typeof parseHost>) {
  if (a.port && b.port && a.port !== b.port) return false;
  return (
    a.name === b.name ||
    (a.name.startsWith("*.") && b.name.endsWith(a.name.slice(1))) ||
    (b.name.startsWith("*.") && a.name.endsWith(b.name.slice(1)))
  );
}

function urisOverlap(a: string, b: string) {
  return (
    a === b || (a.endsWith("*") && b.startsWith(a.slice(0, -1))) || (b.endsWith("*") && a.startsWith(b.slice(0, -1)))
  );
}

function routesOverlap(a: ReturnType<typeof routeRule>, b: ReturnType<typeof routeRule>) {
  if (a.extraVars && b.extraVars && a.extraVars !== b.extraVars) return false;
  const { methods, hosts } = b;
  if (a.methods && methods && !a.methods.some((method) => methods.includes(method))) return false;
  if (a.hosts && hosts && !a.hosts.some((left) => hosts.some((right) => hostsOverlap(left, right)))) return false;
  return a.uris.some((left) => b.uris.some((right) => urisOverlap(left, right)));
}
