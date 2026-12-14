import { expect, test } from "bun:test";
import { ClientStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import {
  type GatewayCredentialReader,
  GatewayRemoteReadError,
  GatewayRemoteWriteError,
  type GatewayRemoteWriter,
} from "../application/gateway.port";
import { createGatewayService } from "../application/gateway.service";
import type { serializePlan } from "../domain/output";
import { getDefinition, getResourceId } from "../domain/resources";
import { createResourceState, repoObject } from "./test-helpers";

const secret = "密钥🔑";
const credentials: GatewayCredentialReader = {
  async readByClientCode(code) {
    return code === "iam" ? { clientSecret: secret, status: ClientStatus.Enable, isDelete: false } : null;
  },
};
const input = {
  scope: "test:iam",
  yaml: `service: { desc: new }
upstreams: [{ key: api, nodes: { "api:80": 1 } }]
consumers: [{ key: reader }]`,
  variables: {},
};
const applyInput = { ...input, dryRun: false, prune: false };

test("service construction rejects an invalid environment", () => {
  expect(() => createGatewayService({ gatewayEnv: "test:iam", credentials })).toThrow();
});

test("validation authenticates the scoped client and compares the entire UTF-8 secret", async () => {
  const service = createGatewayService({ gatewayEnv: "test", credentials });
  expect(await service.validate(input, secret)).toMatchObject({
    valid: true,
    resources: { services: 1, consumers: 1, upstreams: 1 },
    issues: [],
  });
  for (const wrong of ["", "密钥", "密钥🔒", `${secret}\0`]) {
    expect(await captureRejection(service.validate(input, wrong))).toMatchObject({ code: "GATEWAY_UNAUTHORIZED" });
  }
  expect(await captureRejection(service.validate({ ...input, scope: "test:other" }, secret))).toMatchObject({
    code: "GATEWAY_UNAUTHORIZED",
  });
  expect(await captureRejection(service.validate({ ...input, yaml: "{}" }, secret))).toMatchObject({
    code: "GATEWAY_VALIDATION_FAILED",
    data: { valid: false, issues: [{ code: "SERVICE_REQUIRED", path: "service" }] },
  });
});

function memoryRemote() {
  const state = createResourceState({ services: [repoObject({ id: "iam.test", desc: "old" })] });
  const writer: GatewayRemoteWriter = {
    async assertRestorableDeletions() {},
    async upsert(kind, id, value) {
      await this.delete(kind, id);
      state[kind].push(value);
    },
    async delete(kind, id) {
      state[kind] = state[kind].filter((resource) => getResourceId(getDefinition(kind), resource) !== id);
    },
  };
  return { remote: { read: async () => ({ resources: structuredClone(state), invalidItems: [] }) }, writer, state };
}

test("diff and dry-run plan without writing, then publication converges on the same plan", async () => {
  const { remote, writer, state } = memoryRemote();
  const service = createGatewayService({ gatewayEnv: "test", credentials, remote, writer });
  const before = structuredClone(state);
  const plan = {
    creates: [
      { kind: "upstreams", id: "iam.api.test" },
      { kind: "consumers", id: "iam_reader_test" },
    ],
    updates: [{ kind: "services", id: "iam.test" }],
    deletes: [],
    ignored: [],
    conflicts: [],
    trafficConflicts: [],
  } satisfies ReturnType<typeof serializePlan>;
  expect(await service.diff(input, secret)).toEqual({ outcome: "preview", plan });
  expect(await service.apply({ ...applyInput, dryRun: true }, secret)).toMatchObject({ outcome: "preview", plan });
  expect(state).toEqual(before);
  expect(await service.apply(applyInput, secret)).toMatchObject({ outcome: "applied", written: true, plan });
  expect(state.services).toMatchObject([{ id: "iam.test", desc: "new" }]);
  expect(await service.apply(applyInput, secret)).toMatchObject({ outcome: "no_change", written: false });
});

test.each([
  { effect: "rejected", code: "GATEWAY_APPLY_ROLLED_BACK", outcome: "rolled_back" },
  { effect: "unknown", code: "GATEWAY_APPLY_UNKNOWN", outcome: "unknown" },
] as const)("write outcome $effect compensates previous creates and updates", async ({ effect, code, outcome }) => {
  const { remote, writer, state } = memoryRemote();
  const before = structuredClone(state);
  const service = createGatewayService({
    gatewayEnv: "test",
    credentials,
    remote,
    writer: {
      ...writer,
      async upsert(kind, id, value) {
        if (kind === "consumers") throw new GatewayRemoteWriteError(effect);
        await writer.upsert(kind, id, value);
      },
    },
  });
  expect(await captureRejection(service.apply(applyInput, secret))).toMatchObject({
    code,
    data: { outcome, writeAttempted: true },
  });
  expect(state).toEqual(before);
  const retry = await service.apply({ ...applyInput, dryRun: true }, secret);
  expect(retry).toMatchObject({ outcome: "preview" });
  if (effect === "unknown")
    expect(retry).toMatchObject({ blocked: true, blockReason: "apply_unknown", recoveryToken: expect.any(String) });
  else expect(retry).not.toHaveProperty("blocked");
});

test.each([
  { error: new GatewayRemoteReadError("invalid"), code: "GATEWAY_REMOTE_INVALID" },
  { error: new GatewayRemoteReadError("unavailable"), code: "GATEWAY_REMOTE_UNAVAILABLE" },
  { error: new Error("private detail"), code: "GATEWAY_REMOTE_UNAVAILABLE" },
])("a read failure produces $code without exposing the cause", async ({ error, code }) => {
  const { writer } = memoryRemote();
  const remote = {
    read: async () => {
      throw error;
    },
  };
  const service = createGatewayService({ gatewayEnv: "test", credentials, remote, writer });
  const message =
    code === "GATEWAY_REMOTE_INVALID"
      ? "APISIX returned an invalid or incomplete resource list"
      : "APISIX resource reading failed";
  expect(await captureRejection(service.diff(input, secret))).toMatchObject({ code, message });
  expect(await captureRejection(service.apply(applyInput, secret))).toMatchObject({
    code,
    message,
  });
});
