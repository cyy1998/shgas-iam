import { randomUUID } from "node:crypto";
import { createErrorHandler } from "@iam/api-core/middlewares";
import type { ClientSnapshotValue } from "@iam/client-snapshot";
import { ClientSnapshotUnavailableError } from "@iam/client-snapshot";
import type { SubjectFactsSnapshot } from "@iam/client-subject-projection";
import { ClientSsoCallbackType, ClientSsoProtocol, ClientStatus, SubjectClaim } from "@iam/contracts";
import type { CustomSsoAuthorizationOptions } from "@iam/custom-sso";
import { createCustomSsoRedisTestScope } from "@iam/custom-sso/testing";
import { createSessionRedisTestScope } from "@iam/session-kernel/testing";
import {
  requireSubjectAccessOperation,
  SubjectAccessDisabledError,
  type SubjectAccessOperation,
  type SubjectAccessOperationBarrierPort,
  SubjectAccessUnavailableError,
} from "@iam/subject-access";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import { type CustomSsoCompositionOptions, createCustomSsoComposition } from "@sso-api/composition/custom-sso";
import { createProtocolOperations } from "@sso-api/composition/sessions";
import { createCustomSsoClientAuthRateLimiter } from "@sso-api/services/sso/client-auth-rate-limit";
import { Hono } from "hono";
import { apiRedis } from "../support/fixture-lifecycle";
import { createTestUserSession } from "../support/test-user-session.fixture";

export interface CustomSsoFixtureOptions {
  codeTtlSeconds?: number;
  tokenTtlSeconds?: number;
  continuationTtlSeconds?: number;
  subjectIdentifier?: string;
  barrier?: SubjectAccessOperationBarrierPort;
  subjectFacts?: { read: (subject: string) => Promise<SubjectFactsSnapshot | null> };
  businessClientCode?: string;
  clients?: CustomSsoCompositionOptions["authorization"]["clients"];
  credentials?: CustomSsoCompositionOptions["access"]["credentials"];
  admission?: CustomSsoAuthorizationOptions["admission"];
  wechatQrEnabled?: boolean;
  trustProxy?: boolean;
  listEnabledSsoRedirectTargets?: CustomSsoCompositionOptions["listEnabledSsoRedirectTargets"];
}

export async function fixture({
  codeTtlSeconds = 30,
  tokenTtlSeconds = 45,
  continuationTtlSeconds = 60,
  subjectIdentifier = randomUUID(),
  barrier,
  subjectFacts,
  businessClientCode = "app",
  clients,
  credentials,
  admission,
  wechatQrEnabled = false,
  trustProxy = true,
  listEnabledSsoRedirectTargets = async () => [],
}: CustomSsoFixtureOptions = {}) {
  const url = apiRedis.url;
  const resources = createTestResourceCleanupStack();
  let stopped = false;
  const close = apiRedis.registerStopExecutor(async () => {
    stopped = true;
    await resources.close();
  });
  try {
    const trackStop = resources.registerCleanup;
    const scope = await createSessionRedisTestScope(url, { user: 120, client: 60 }, trackStop);
    scope.close = close;
    const codes = await createCustomSsoRedisTestScope(url, trackStop);
    const clientAuthRedis = await createCustomSsoRedisTestScope(url, trackStop);
    const kernel = scope.createFactoryForOperations<SubjectAccessOperation>(requireSubjectAccessOperation);
    const state = {
      generation: randomUUID(),
      permission: "enabled",
      permissionReads: 0,
      factsReads: 0,
      clientReads: 0,
      clientUnavailable: false,
      gatewayAuditFails: false,
      businessAuditFails: false,
    };
    const audits: Array<{ action: string; outcome: string }> = [];
    const warnings: unknown[] = [];
    const logger = {
      info() {},
      warn(fields: unknown) {
        warnings.push(fields);
      },
      error() {},
      bindings: () => ({ sourceApp: "root-test" }),
    };
    let duringFacts: (() => Promise<void>) | undefined;
    let client: ClientSnapshotValue = {
      clientCode: "iam",
      status: ClientStatus.Enable,
      admissionEnabled: false,
      admissionFilter: null,
      ssoEnabled: true,
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackType: ClientSsoCallbackType.Business,
        callbackEndpoint: "https://app.example/callback",
        validRedirectUrls: ["https://app.example/callback"],
        subjectClaims: [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileName],
      },
    };
    const loggerOptions = { logger, loginEndpoint: "/portal/login", retryAfterSeconds: 3 };
    const operations = createProtocolOperations(
      kernel,
      barrier ?? {
        async readCommittedTransitionId() {
          state.permissionReads++;
          if (state.permission === "disabled") throw new SubjectAccessDisabledError();
          if (state.permission === "unknown") throw new SubjectAccessUnavailableError();
          return state.generation;
        },
      },
    );
    const composition = createCustomSsoComposition({
      ...loggerOptions,
      clientAuthRateLimiter: createCustomSsoClientAuthRateLimiter({
        redis: clientAuthRedis.redis,
        namespace: codes.namespace,
      }),
      trustProxy,
      wechatQrEnabled,
      operations,
      endpoints: {
        ssoInternalOrigin: "https://iam.internal",
        ssoExternalOrigin: "https://iam.example",
        authorizationEndpoint: "/sso/authorize",
        logoutEndpoint: "/sso/logout",
        thirdPartyOAEndpoint: "/sso/thirdparty/oa",
      },
      listEnabledSsoRedirectTargets,
      authorization: {
        kernel,
        clients: clients ?? {
          async acquire(code) {
            state.clientReads++;
            if (state.clientUnavailable) throw new ClientSnapshotUnavailableError();
            return { kind: "present", value: { ...client, clientCode: code } };
          },
        },
        redis: codes.redis,
        namespace: codes.namespace,
        codeTtlSeconds,
        continuationTtlSeconds,
        admission: admission ?? {
          evaluate() {
            throw new Error("Admission requires a published User Document fixture");
          },
        },
      },
      access: {
        tokenTtlSeconds,
        business: {
          audit: {
            async recordAuditLog(input) {
              if (state.businessAuditFails) throw new Error("Business audit unavailable");
              audits.push(input);
            },
          },
          logger,
        },
        managed: {
          audit: {
            async recordAuditLog(input) {
              if (state.gatewayAuditFails) throw new Error("Gateway audit unavailable");
              audits.push(input);
            },
          },
          logger,
        },
        credentials: credentials ?? {
          async authenticate(clientCode, secret) {
            if (secret === "unknown") throw new SubjectAccessUnavailableError();
            return secret === "business-secret" ? { clientCode } : null;
          },
        },
      },
      subjectFacts: subjectFacts ?? {
        async read() {
          state.factsReads++;
          await duringFacts?.();
          return {
            subjectIdentifier,
            sourceVersion: "1",
            profile: { username: "138550", name: "已发布资料", phone: null },
            employments: [],
          };
        },
      },
    });
    const app = new Hono();
    app.onError(createErrorHandler(logger));
    app.route("/sso", composition.router);
    if (stopped) throw new Error("Custom SSO fixture stopped during initialization");
    return {
      ...composition,
      app,
      scope,
      close,
      codes,
      clientAuthRedis,
      kernel,
      state,
      businessClientCode,
      audits,
      warnings,
      subjectIdentifier,
      operations,
      login: () => createTestUserSession(kernel, operations, subjectIdentifier),
      setClient(value: ClientSnapshotValue) {
        client = value;
      },
      getClient: () => client,
      duringFacts(action: () => Promise<void>) {
        duringFacts = action;
      },
    };
  } catch (failure) {
    return await resources.cleanupAfterFailure(failure);
  }
}
