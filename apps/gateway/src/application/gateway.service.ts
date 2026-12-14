import { ClientStatus } from "@iam/contracts-core";
import { parseDocument } from "yaml";
import { materializeManifest, parseManifestScope, scopeSegmentPattern } from "../domain/manifest";
import { renderEnvKeysOnly, renderEnvValue } from "../domain/manifest-placeholders";
import { serializePlan } from "../domain/output";
import { planChanges } from "../domain/planner";
import { countResources } from "../domain/resources";
import { isRecord, type LoadedManifest, type ManifestScope, type ValidationIssue } from "../domain/types";
import { validationIssueMessages } from "../domain/validation-issue";
import { validateManifest, validateSensitiveValues } from "../domain/validators";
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
  timingSafeEqual?: (left: Uint8Array, right: Uint8Array) => boolean;
}) {
  if (typeof deps.gatewayEnv !== "string" || !scopeSegmentPattern.test(deps.gatewayEnv))
    throw new Error("Invalid gateway environment");
  const execution = createGatewayExecution();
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

  async function preview(manifest: LoadedManifest) {
    if (!deps.remote) throw new GatewayError("GATEWAY_REMOTE_UNAVAILABLE", "APISIX is unavailable");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deps.operationTimeoutMs ?? 60_000);
    try {
      const remote = await deps.remote.read(controller.signal);
      return { outcome: "preview", plan: serializePlan(planChanges(manifest, remote)) };
    } catch (error) {
      if (error instanceof GatewayRemoteReadError && error.reason === "invalid")
        throw new GatewayError("GATEWAY_REMOTE_INVALID", error.message);
      throw new GatewayError("GATEWAY_REMOTE_UNAVAILABLE", "APISIX resource reading failed");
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
      return execution.run(async () => {
        if (input.dryRun) return { ...(await preview(manifest)), dryRun: true, prune: input.prune };
        if (!deps.remote || !deps.writer) throw new GatewayError("GATEWAY_REMOTE_UNAVAILABLE", "APISIX is unavailable");
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), deps.operationTimeoutMs ?? 60_000);
        try {
          let remote: Awaited<ReturnType<GatewayRemoteReader["read"]>>;
          try {
            remote = await deps.remote.read(controller.signal);
          } catch (error) {
            throw new GatewayError(
              error instanceof GatewayRemoteReadError && error.reason === "invalid"
                ? "GATEWAY_REMOTE_INVALID"
                : "GATEWAY_REMOTE_UNAVAILABLE",
              "APISIX resource reading failed",
            );
          }
          return await publishGatewayPlan({
            writer: deps.writer,
            plan: planChanges(manifest, remote),
            prune: input.prune,
            signal: controller.signal,
            block: execution.block,
          });
        } finally {
          clearTimeout(timer);
        }
      });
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

const utf8Encoder = new TextEncoder();

function constantTimeEqual(
  supplied: string,
  expected: string,
  compareBytes?: (left: Uint8Array, right: Uint8Array) => boolean,
): boolean {
  const left = utf8Encoder.encode(supplied);
  const right = utf8Encoder.encode(expected);
  if (compareBytes) {
    return left.length === right.length && compareBytes(left, right);
  }
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let i = 0; i < length; i++) {
    difference |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return difference === 0;
}
