import { resourceDefinitions } from "../resources";
import { resolveScopeCapabilities } from "../scope-policy";
import { isRecord, type LoadedManifest, type ManifestObject, type ResourceKind, type ValidationIssue } from "../types";

type Validator = (manifest: LoadedManifest) => ValidationIssue[];

const validators: Validator[] = [
  validateSourceSchema,
  validatePluginMetadataOwnership,
  validateIamSsoCallbackOwnership,
  validateTlsMaterial,
  validateSensitiveValues,
  validateTrustedProxy,
  validateIamLoggingPolicy,
];

function validatePluginMetadataOwnership(manifest: LoadedManifest): ValidationIssue[] {
  if (
    !resolveScopeCapabilities(manifest.scope).canManagePluginMetadata &&
    manifest.resources.plugin_metadata.length > 0
  ) {
    return [{ code: "PLUGIN_METADATA_SCOPE_FORBIDDEN", file: manifest.manifest, path: "plugin_metadata" }];
  }
  return [];
}

function validateIamSsoCallbackOwnership(manifest: LoadedManifest): ValidationIssue[] {
  if (resolveScopeCapabilities(manifest.scope).canPublishCrossClientSsoCallbacks) return [];

  const issues: ValidationIssue[] = [];
  for (const kind of ["routes", "plugin_configs", "services", "consumers"] as const) {
    for (const [index, resource] of manifest.resources[kind].entries()) {
      const plugins = getPlugins(resource);
      if (!plugins || !Object.hasOwn(plugins, "iam-sso-callback")) continue;
      const callback = plugins["iam-sso-callback"];
      if (isRecord(callback) && callback.client_code === manifest.scope.app) continue;
      issues.push({
        code: "IAM_SSO_CALLBACK_CLIENT_SCOPE_FORBIDDEN",
        file: manifest.manifest,
        path: `${kind}[${index}].plugins.iam-sso-callback.client_code`,
      });
    }
  }
  return issues;
}

function validateTlsMaterial(manifest: LoadedManifest): ValidationIssue[] {
  return manifest.resources.ssls.flatMap((resource, index) =>
    typeof resource.cert === "string" &&
    resource.cert.length > 0 &&
    typeof resource.key === "string" &&
    resource.key.length > 0
      ? []
      : [{ code: "SSL_MATERIAL_REQUIRED", file: manifest.manifest, path: `ssls[${index}]` }],
  );
}

const generatedSourceFields = ["id", "name", "service_id", "upstream_id", "plugin_config_id"];
const reservedSourceLabels = ["managed_by", "source", "env", "app"];
const localKeyPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function validateManifest(
  manifest: LoadedManifest,
  options: { sensitiveValues?: boolean } = {},
): ValidationIssue[] {
  return validators
    .filter((validator) => options.sensitiveValues !== false || validator !== validateSensitiveValues)
    .flatMap((validator) => validator(manifest));
}

function validateSourceSchema(manifest: LoadedManifest): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const source = manifest.source;
  const service = source.service;
  const serviceIsRecord = isRecord(service);

  if (!serviceIsRecord) {
    issues.push({
      code: "SERVICE_REQUIRED",
      file: manifest.manifest,
      path: "service",
    });
  }

  if (Object.hasOwn(source, "plugin_configs")) {
    issues.push({
      code: "PLUGIN_CONFIGS_LOCATION",
      file: manifest.manifest,
      path: "plugin_configs",
    });
  }

  if (serviceIsRecord) {
    validateGeneratedFields(manifest.manifest, "service", service, issues);
    validateReservedLabels(manifest.manifest, "service", service, issues);
  }

  for (const sourceList of getSourceLists(manifest)) {
    validateLocalKeys(manifest.manifest, sourceList.path, sourceList.items, issues);
    for (const [index, item] of sourceList.items.entries()) {
      const basePath = `${sourceList.path}[${index}]`;
      validateGeneratedFields(manifest.manifest, basePath, item, issues);
      validateReservedLabels(manifest.manifest, basePath, item, issues);
    }
  }

  validateRouteSourceReferences(manifest, issues);

  return issues;
}

function validateLocalKeys(file: string, sourcePath: string, items: ManifestObject[], issues: ValidationIssue[]): void {
  const seen = new Set<string>();

  for (const [index, item] of items.entries()) {
    const key = item.key;
    const keyPath = `${sourcePath}[${index}].key`;

    if (typeof key !== "string") {
      issues.push({
        code: "LOCAL_KEY_REQUIRED",
        file,
        path: keyPath,
      });
      continue;
    }

    if (!localKeyPattern.test(key)) {
      issues.push({
        code: "LOCAL_KEY_INVALID",
        file,
        path: keyPath,
      });
    }

    if (seen.has(key)) {
      issues.push({
        code: "LOCAL_KEY_DUPLICATE",
        file,
        path: keyPath,
      });
      continue;
    }

    seen.add(key);
  }
}

function validateGeneratedFields(
  file: string,
  basePath: string,
  resource: ManifestObject,
  issues: ValidationIssue[],
): void {
  for (const field of generatedSourceFields) {
    if (Object.hasOwn(resource, field)) {
      issues.push({
        code: "GENERATED_FIELD",
        file,
        path: `${basePath}.${field}`,
      });
    }
  }
}

function validateReservedLabels(
  file: string,
  basePath: string,
  resource: ManifestObject,
  issues: ValidationIssue[],
): void {
  if (!isRecord(resource.labels)) {
    return;
  }

  for (const label of reservedSourceLabels) {
    if (Object.hasOwn(resource.labels, label)) {
      issues.push({
        code: "RESERVED_LABEL",
        file,
        path: `${basePath}.labels.${label}`,
      });
    }
  }
}

function validateRouteSourceReferences(manifest: LoadedManifest, issues: ValidationIssue[]): void {
  const upstreamKeys = new Set(
    getSourceListItems(manifest.source.upstreams)
      .map((item) => item.key)
      .filter((key): key is string => typeof key === "string"),
  );
  const pluginConfigKeys = new Set(
    getSourceListItems(isRecord(manifest.source.service) ? manifest.source.service.plugin_configs : undefined)
      .map((item) => item.key)
      .filter((key): key is string => typeof key === "string"),
  );

  for (const [index, route] of getSourceListItems(manifest.source.routes).entries()) {
    if (route.terminal !== true) {
      if (typeof route.upstream !== "string") {
        issues.push({
          code: "UPSTREAM_REQUIRED",
          file: manifest.manifest,
          path: `routes[${index}].upstream`,
        });
      } else if (!upstreamKeys.has(route.upstream)) {
        issues.push({
          code: "REFERENCE_NOT_FOUND",
          file: manifest.manifest,
          path: `routes[${index}].upstream`,
        });
      }
    }

    if (route.plugin_config !== undefined) {
      if (typeof route.plugin_config !== "string") {
        issues.push({
          code: "PLUGIN_CONFIG_REFERENCE_INVALID",
          file: manifest.manifest,
          path: `routes[${index}].plugin_config`,
        });
      } else if (!pluginConfigKeys.has(route.plugin_config)) {
        issues.push({
          code: "REFERENCE_NOT_FOUND",
          file: manifest.manifest,
          path: `routes[${index}].plugin_config`,
        });
      }
    }
  }
}

function getSourceLists(manifest: LoadedManifest): Array<{ path: string; items: ManifestObject[] }> {
  return [
    { path: "upstreams", items: getSourceListItems(manifest.source.upstreams) },
    { path: "plugin_metadata", items: getSourceListItems(manifest.source.plugin_metadata) },
    { path: "routes", items: getSourceListItems(manifest.source.routes) },
    {
      path: "service.plugin_configs",
      items: getSourceListItems(isRecord(manifest.source.service) ? manifest.source.service.plugin_configs : undefined),
    },
    { path: "consumers", items: getSourceListItems(manifest.source.consumers) },
    { path: "ssls", items: getSourceListItems(manifest.source.ssls) },
  ];
}

function getSourceListItems(value: unknown): ManifestObject[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

export function validateSensitiveValues(manifest: LoadedManifest): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  for (const definition of resourceDefinitions) {
    const file = manifest.manifest;
    for (const [index, resource] of manifest.resources[definition.kind].entries()) {
      collectSensitiveIssues(file, `${definition.topKey}[${index}]`, resource, definition.kind, issues);
    }
  }

  return issues;
}

function validateTrustedProxy(manifest: LoadedManifest): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  for (const definition of resourceDefinitions) {
    const file = manifest.manifest;
    for (const [index, resource] of manifest.resources[definition.kind].entries()) {
      collectTrustedProxyIssues(file, `${definition.topKey}[${index}]`, resource, issues);
    }
  }

  return issues;
}

function validateIamLoggingPolicy(manifest: LoadedManifest): ValidationIssue[] {
  if (!resolveScopeCapabilities(manifest.scope).enforcesIamLoggingPolicy) {
    return [];
  }

  const issues: ValidationIssue[] = [];
  const pluginConfigsById = new Map(
    manifest.resources.plugin_configs
      .filter((config) => typeof config.id === "string")
      .map((config) => [config.id as string, config]),
  );

  for (const [index, route] of manifest.resources.routes.entries()) {
    const routePlugins = getPlugins(route);
    const pluginConfig =
      typeof route.plugin_config_id === "string" ? pluginConfigsById.get(route.plugin_config_id) : undefined;
    const requestId =
      routePlugins && Object.hasOwn(routePlugins, "request-id")
        ? routePlugins["request-id"]
        : getPlugins(pluginConfig)?.["request-id"];
    if (!isRecord(requestId) || (isRecord(requestId._meta) && requestId._meta.disable === true)) {
      issues.push({
        code: "IAM_REQUEST_ID_REQUIRED",
        file: manifest.manifest,
        path: `routes[${index}]`,
      });
    }
  }

  for (const kind of ["routes", "plugin_configs", "services", "consumers"] as const) {
    for (const [index, resource] of manifest.resources[kind].entries()) {
      collectForbiddenLoggerPluginIssues(manifest.manifest, `${kind}[${index}].plugins`, getPlugins(resource), issues);
    }
  }

  return issues;
}

function getPlugins(resource: unknown): Record<string, unknown> | undefined {
  if (!isRecord(resource)) return undefined;
  const plugins = resource.plugins;
  return isRecord(plugins) ? plugins : undefined;
}

function collectForbiddenLoggerPluginIssues(
  file: string,
  basePath: string,
  plugins: Record<string, unknown> | undefined,
  issues: ValidationIssue[],
) {
  if (!plugins) return;
  for (const pluginName of ["loki-logger", "http-logger", "file-logger"]) {
    if (Object.hasOwn(plugins, pluginName)) {
      issues.push({
        code: "IAM_LOGGER_FORBIDDEN",
        file,
        path: `${basePath}.${pluginName}`,
      });
    }
  }
}

function collectSensitiveIssues(
  file: string,
  basePath: string,
  value: unknown,
  kind: ResourceKind,
  issues: ValidationIssue[],
): void {
  walkValue(value, basePath, (currentPath, currentValue, segments) => {
    if (typeof currentValue === "string" && containsSecretMaterial(currentValue) && !isSecretReference(currentValue)) {
      issues.push({
        code: "SECRET_REFERENCE_REQUIRED",
        file,
        path: currentPath,
      });
      return;
    }

    const field = segments.at(-1);
    const callbackSecret =
      segments.length === 3 &&
      segments[0] === "plugins" &&
      segments[1] === "iam-sso-callback" &&
      field === "client_secret";
    if (
      callbackSecret
        ? typeof currentValue !== "string" || !envSecretReference.test(currentValue)
        : typeof currentValue === "string" &&
          isSensitiveField(kind, segments) &&
          !isAllowedSensitivePlaceholder(currentValue, field)
    ) {
      issues.push({
        code: "SECRET_REFERENCE_REQUIRED",
        file,
        path: currentPath,
      });
    }
  });
}

function collectTrustedProxyIssues(file: string, basePath: string, value: unknown, issues: ValidationIssue[]): void {
  walkValue(value, basePath, (currentPath, currentValue) => {
    if (
      typeof currentValue === "string" &&
      /\.plugins\.real-ip\.trusted_addresses\[\d+\]$/.test(currentPath) &&
      isAllAddressesCidr(currentValue)
    ) {
      issues.push({
        code: "TRUSTED_PROXY_ALL_ADDRESSES",
        file,
        path: currentPath,
      });
    }
  });
}

function walkValue(
  value: unknown,
  currentPath: string,
  visitor: (path: string, value: unknown, segments: readonly (string | number)[]) => void,
  segments: readonly (string | number)[] = [],
): void {
  visitor(currentPath, value, segments);

  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      walkValue(item, `${currentPath}[${index}]`, visitor, [...segments, index]);
    });
    return;
  }

  if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      walkValue(child, `${currentPath}.${key}`, visitor, [...segments, key]);
    }
  }
}

function containsSecretMaterial(value: string): boolean {
  return (
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(value) ||
    /(?:password|secret|private[_-]?key|admin[_-]?key|jwt[_-]?secret|signature[_-]?key)\s*[:=]/i.test(value)
  );
}

function isAllAddressesCidr(value: string): boolean {
  return value === "0.0.0.0/0" || value === "::/0";
}

const ssoSecretField = /^(?:client|sso)_secret$/i;
const envSecretReference = /^\$\{[A-Z0-9_]+\}$/;

function isSensitiveField(kind: ResourceKind, segments: readonly (string | number)[]): boolean {
  const key = segments.at(-1);
  if (typeof key !== "string") return false;
  if (
    /^(?:password|secret|private[_-]?key|admin[_-]?key|jwt[_-]?secret|signature[_-]?key|apikey|api[_-]?key)$/i.test(key)
  ) {
    return true;
  }
  return (
    ssoSecretField.test(key) ||
    (kind === "ssls" && segments.length === 1 && key === "key") ||
    (segments.length === 3 && segments[0] === "plugins" && segments[1] === "key-auth" && key === "key") ||
    (kind === "consumers" &&
      segments.length === 4 &&
      segments[0] === "credentials" &&
      typeof segments[1] === "number" &&
      segments[2] === "config" &&
      key === "key")
  );
}

function isAllowedSensitivePlaceholder(value: string, field: string | number | undefined): boolean {
  if (typeof field === "string" && ssoSecretField.test(field)) {
    return envSecretReference.test(value) || isExternalSecretReference(value);
  }
  return isSecretReference(value) || value.startsWith("${") || value.endsWith("_REF");
}

function isSecretReference(value: string): boolean {
  return /^\$\{[A-Z0-9_]+(?::[^}]*)?\}$/.test(value) || isExternalSecretReference(value);
}

function isExternalSecretReference(value: string): boolean {
  return /^(?:secret|vault):\/\//.test(value);
}
