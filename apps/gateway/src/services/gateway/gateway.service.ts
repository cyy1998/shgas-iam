import { timingSafeEqual } from "node:crypto";
import { ClientStatus } from "@iam/contracts-core";
import { BAD_GATEWAY, BAD_REQUEST, SERVICE_UNAVAILABLE, UNAUTHORIZED } from "@iam/contracts-core/http";
import { parseDocument } from "yaml";
import { ApisixReadError } from "../../apisix.error";
import { isRecord, materializeManifest, parseManifestScope } from "../../manifest";
import { renderEnvKeysOnly, renderEnvValue } from "../../manifest-placeholders";
import { serializePlan } from "../../output";
import { planChanges } from "../../planner";
import { countResources } from "../../resources";
import type { LoadedManifest, ManifestScope, ValidationIssue } from "../../types";
import { validationIssueMessages } from "../../validation-issue";
import { validateManifest, validateSensitiveValues } from "../../validators";
import { GatewayError } from "./gateway.error";
import type { GatewayCredentialReader, GatewayRemoteReader, GatewayRemoteWriter } from "./gateway.port";
import type { GatewayApplyInput, GatewayInput } from "./gateway.schema";
import { createGatewayExecution } from "./gateway-execution";
import { publishGatewayPlan } from "./gateway-publication";

export type { GatewayInput } from "./gateway.schema";

export function createGatewayService(deps: {
  credentials: GatewayCredentialReader;
  remote?: GatewayRemoteReader;
  writer?: GatewayRemoteWriter;
  operationTimeoutMs?: number;
}) {
  const execution = createGatewayExecution();
  async function prepare(input: GatewayInput, secret: string) {
    let scope: ManifestScope;
    try {
      scope = parseManifestScope(input.scope);
    } catch {
      throw new GatewayError("GATEWAY_INPUT_INVALID", "scope must use lowercase <env>:<app> segments", BAD_REQUEST);
    }
    let credential: Awaited<ReturnType<GatewayCredentialReader["readByClientCode"]>>;
    try {
      credential = await deps.credentials.readByClientCode(scope.app);
    } catch {
      throw new GatewayError(
        "GATEWAY_AUTH_UNAVAILABLE",
        "Client authentication is temporarily unavailable",
        SERVICE_UNAVAILABLE,
      );
    }
    if (
      !credential ||
      credential.isDelete ||
      credential.status !== ClientStatus.Enable ||
      !sameSecret(secret, credential.clientSecret)
    ) {
      throw new GatewayError("GATEWAY_UNAUTHORIZED", "Client authentication failed", UNAUTHORIZED);
    }
    let sourceManifest: LoadedManifest;
    try {
      const document = parseDocument(input.yaml, { logLevel: "silent" });
      if (document.errors.length > 0) throw new Error("invalid YAML");
      const source: unknown = document.toJS({ maxAliasCount: 100 });
      if (!isRecord(source)) throw new Error("invalid manifest");
      sourceManifest = materializeManifest(source, input.scope);
    } catch {
      throw new GatewayError("GATEWAY_INPUT_INVALID", "yaml must contain a valid manifest object", BAD_REQUEST);
    }
    const sourceIssues = validateManifest(sourceManifest);
    let rendered: unknown;
    let keyRendered: unknown;
    try {
      rendered = renderEnvValue(sourceManifest.source, input.variables, "request");
      keyRendered = renderEnvKeysOnly(sourceManifest.source, input.variables, "request");
    } catch {
      throw new GatewayError(
        "GATEWAY_VARIABLES_INVALID",
        "Every YAML placeholder requires a request variable",
        BAD_REQUEST,
      );
    }
    if (!isRecord(rendered) || !isRecord(keyRendered))
      throw new GatewayError("GATEWAY_INPUT_INVALID", "yaml must contain a manifest object", BAD_REQUEST);
    let manifest: LoadedManifest;
    let keyManifest: LoadedManifest;
    try {
      manifest = materializeManifest(rendered, input.scope);
      keyManifest = materializeManifest(keyRendered, input.scope);
    } catch {
      throw new GatewayError("GATEWAY_INPUT_INVALID", "yaml must contain a valid manifest object", BAD_REQUEST);
    }
    const issues = [
      ...sourceIssues,
      ...validateSensitiveValues(keyManifest),
      ...validateManifest(manifest, { sensitiveValues: false }),
    ];
    if (issues.length > 0) {
      throw new GatewayError("GATEWAY_VALIDATION_FAILED", "Manifest validation failed", BAD_REQUEST, {
        valid: false,
        resources: countResources(manifest.resources),
        issues: safeIssues(issues),
      });
    }
    return manifest;
  }

  async function preview(manifest: LoadedManifest) {
    if (!deps.remote)
      throw new GatewayError("GATEWAY_REMOTE_UNAVAILABLE", "APISIX is unavailable", SERVICE_UNAVAILABLE);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deps.operationTimeoutMs ?? 60_000);
    try {
      const remote = await deps.remote.read(controller.signal);
      return { outcome: "preview", plan: serializePlan(planChanges(manifest, remote)) };
    } catch (error) {
      if (error instanceof ApisixReadError && error.code === "APISIX_READ_INVALID")
        throw new GatewayError("GATEWAY_REMOTE_INVALID", error.message, BAD_GATEWAY);
      throw new GatewayError("GATEWAY_REMOTE_UNAVAILABLE", "APISIX resource reading failed", SERVICE_UNAVAILABLE);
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
        if (!deps.remote || !deps.writer)
          throw new GatewayError("GATEWAY_REMOTE_UNAVAILABLE", "APISIX is unavailable", SERVICE_UNAVAILABLE);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), deps.operationTimeoutMs ?? 60_000);
        try {
          let remote: Awaited<ReturnType<GatewayRemoteReader["read"]>>;
          try {
            remote = await deps.remote.read(controller.signal);
          } catch (error) {
            throw new GatewayError(
              error instanceof ApisixReadError && error.code === "APISIX_READ_INVALID"
                ? "GATEWAY_REMOTE_INVALID"
                : "GATEWAY_REMOTE_UNAVAILABLE",
              "APISIX resource reading failed",
              error instanceof ApisixReadError && error.code === "APISIX_READ_INVALID"
                ? BAD_GATEWAY
                : SERVICE_UNAVAILABLE,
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

function sameSecret(supplied: string, expected: string) {
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}
