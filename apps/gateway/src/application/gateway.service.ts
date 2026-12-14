import { ClientStatus } from "@iam/contracts-core";
import { parseDocument } from "yaml";
import { formatScope, materializeManifest, parseManifestScope, scopeSegmentPattern } from "../domain/manifest";
import { renderEnvKeysOnly, renderEnvValue } from "../domain/manifest-placeholders";
import { serializePlan } from "../domain/output";
import { planChanges } from "../domain/planner";
import { countResources } from "../domain/resources";
import {
  isRecord,
  type LoadedManifest,
  type ManifestScope,
  type RemoteInventory,
  type ValidationIssue,
} from "../domain/types";
import { validationIssueMessages } from "../domain/validation-issue";
import { validateManifest, validateSensitiveValues } from "../domain/validators";
import { constantTimeEqual, type TimingSafeEqual } from "./constant-time";
import { GatewayError } from "./gateway.error";
import {
  type GatewayClientCredential,
  type GatewayCredentialReader,
  GatewayRemoteReadError,
  type GatewayRemoteReader,
  type GatewayRemoteWriter,
} from "./gateway.port";
import type { GatewayApplyInput, GatewayInput } from "./gateway.schema";
import { createGatewayExecution } from "./gateway-execution";
import { publishGatewayPlan } from "./gateway-publication";

export function createGatewayService(deps: {
  gatewayEnv: string;
  credentials: GatewayCredentialReader;
  remote?: GatewayRemoteReader;
  writer?: GatewayRemoteWriter;
  operationTimeoutMs?: number;
  timingSafeEqual?: TimingSafeEqual;
  generateRecoveryToken?: () => string;
}) {
  if (typeof deps.gatewayEnv !== "string" || !scopeSegmentPattern.test(deps.gatewayEnv))
    throw new Error("Invalid gateway environment");
  const execution = createGatewayExecution(deps);

  async function prepare(input: GatewayInput, secret: string) {
    let scope: ManifestScope;
    try {
      scope = parseManifestScope(input.scope);
    } catch {
      throw new GatewayError("GATEWAY_INPUT_INVALID", "scope must use lowercase <env>:<app> segments");
    }
    let credential: GatewayClientCredential | null;
    try {
      credential = await deps.credentials.readByClientCode(scope.app);
    } catch {
      throw new GatewayError("GATEWAY_AUTH_UNAVAILABLE", "Client authentication is temporarily unavailable");
    }
    if (
      !credential ||
      credential.isDelete ||
      credential.status !== ClientStatus.Enable ||
      !constantTimeEqual(secret, credential.clientSecret, deps.timingSafeEqual)
    ) {
      throw new GatewayError("GATEWAY_UNAUTHORIZED", "Client authentication failed");
    }
    if (scope.env !== deps.gatewayEnv) {
      throw new GatewayError(
        "GATEWAY_SCOPE_ENV_MISMATCH",
        "scope env does not match this gateway instance environment",
      );
    }
    let sourceManifest: LoadedManifest;
    try {
      const document = parseDocument(input.yaml, { logLevel: "silent" });
      if (document.errors.length > 0) throw new Error("invalid YAML");
      const source: unknown = document.toJS({ maxAliasCount: 100 });
      if (!isRecord(source)) throw new Error("invalid manifest");
      sourceManifest = materializeManifest(source, input.scope);
    } catch {
      throw new GatewayError("GATEWAY_INPUT_INVALID", "yaml must contain a valid manifest object");
    }
    const sourceIssues = validateManifest(sourceManifest);
    let rendered: unknown;
    let keyRendered: unknown;
    try {
      rendered = renderEnvValue(sourceManifest.source, input.variables, "request");
      keyRendered = renderEnvKeysOnly(sourceManifest.source, input.variables, "request");
    } catch {
      throw new GatewayError("GATEWAY_VARIABLES_INVALID", "Every YAML placeholder requires a request variable");
    }
    if (!isRecord(rendered) || !isRecord(keyRendered))
      throw new GatewayError("GATEWAY_INPUT_INVALID", "yaml must contain a manifest object");
    let manifest: LoadedManifest;
    let keyManifest: LoadedManifest;
    try {
      manifest = materializeManifest(rendered, input.scope);
      keyManifest = materializeManifest(keyRendered, input.scope);
    } catch {
      throw new GatewayError("GATEWAY_INPUT_INVALID", "yaml must contain a valid manifest object");
    }
    const issues = [
      ...sourceIssues,
      ...validateSensitiveValues(keyManifest),
      ...validateManifest(manifest, { sensitiveValues: false }),
    ];
    if (issues.length > 0) {
      throw new GatewayError("GATEWAY_VALIDATION_FAILED", "Manifest validation failed", {
        valid: false,
        resources: countResources(manifest.resources),
        issues: safeIssues(issues),
      });
    }
    return manifest;
  }

  async function readPlan(manifest: LoadedManifest, signal: AbortSignal) {
    if (!deps.remote) throw new GatewayError("GATEWAY_REMOTE_UNAVAILABLE", "APISIX is unavailable");
    let remote: RemoteInventory;
    try {
      remote = await deps.remote.read(signal);
    } catch (error) {
      if (error instanceof GatewayRemoteReadError && error.reason === "invalid")
        throw new GatewayError("GATEWAY_REMOTE_INVALID", error.message);
      throw new GatewayError("GATEWAY_REMOTE_UNAVAILABLE", "APISIX resource reading failed");
    }
    const plan = planChanges(manifest, remote);
    if (plan.invalidScopeItems.length > 0) {
      throw new GatewayError("GATEWAY_REMOTE_INVALID", "APISIX returned an invalid resource affecting this scope");
    }
    return plan;
  }

  async function preview(manifest: LoadedManifest) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deps.operationTimeoutMs ?? 60_000);
    try {
      const plan = serializePlan(await readPlan(manifest, controller.signal));
      const block = execution.getBlock(formatScope(manifest.scope));
      return {
        outcome: "preview",
        plan,
        ...(block && { blocked: true, blockReason: block.reason, recoveryToken: block.recoveryToken }),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    prepare,
    async diff(input: GatewayInput, secret: string) {
      return preview(await prepare(input, secret));
    },
    async apply(input: GatewayApplyInput, secret: string) {
      const manifest = await prepare(input, secret);
      if (input.dryRun) {
        if (input.recoveryToken !== undefined)
          throw new GatewayError("GATEWAY_INPUT_INVALID", "recoveryToken is only allowed for formal apply");
        execution.assertNoActiveWrite();
        return { ...(await preview(manifest)), dryRun: true, prune: input.prune };
      }
      const { result, recovered } = await execution.runApply(
        { scopeKey: formatScope(manifest.scope), recoveryToken: input.recoveryToken },
        async ({ block }) => {
          if (!deps.writer) throw new GatewayError("GATEWAY_REMOTE_UNAVAILABLE", "APISIX is unavailable");
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), deps.operationTimeoutMs ?? 60_000);
          try {
            return await publishGatewayPlan({
              writer: deps.writer,
              plan: await readPlan(manifest, controller.signal),
              prune: input.prune,
              signal: controller.signal,
              block,
            });
          } finally {
            clearTimeout(timer);
          }
        },
      );
      return recovered ? { ...result, recovered: true } : result;
    },
    async validate(input: GatewayInput, secret: string) {
      const manifest = await prepare(input, secret);
      return { valid: true, resources: countResources(manifest.resources), issues: [] };
    },
  };
}

function safeIssues(issues: ValidationIssue[]) {
  // Recursive paths can contain caller-owned field names; only return known resource locations and static templates.
  const result = issues.map((issue) => ({
    code: issue.code,
    path:
      issue.path
        .match(
          /^(?:service(?:\.plugin_configs)?|services|upstreams|plugin_metadata|plugin_configs|routes|consumers|ssls)(?:\[\d+\])?(?=$|\.|\[)/,
        )?.[0]
        .replace(/^services\[0\]/, "service")
        .replace(/^plugin_configs\[/, "service.plugin_configs[") ?? "manifest",
    message: validationIssueMessages[issue.code],
  }));
  return result.filter(
    (issue, index) => result.findIndex((other) => other.path === issue.path && other.code === issue.code) === index,
  );
}

export type GatewayService = ReturnType<typeof createGatewayService>;
