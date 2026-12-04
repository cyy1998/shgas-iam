import type { createSubjectAccessOperations, SubjectAccessOperation } from "@backend/identity/subject-access";
import { requireSubjectAccessOperation } from "@backend/identity/subject-access";
import { createRouter } from "@backend/platform/http/core/create-router";
import { sensitiveNoStore } from "@backend/platform/http/http";
import {
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_DEFINITION,
  CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME,
} from "@backend/platform/http/http/custom-sso-delivery.openapi";
import { createPublicAuthenticationHandler } from "@backend/platform/http/middlewares/public-authentication";
import type { PublicBindings } from "@backend/platform/http/types/lib";
import type { CustomSsoClientAuthRateLimiter } from "@backend/protocols/custom-sso/client-auth-rate-limit";
import type { CustomSsoLoggerPort } from "@backend/protocols/custom-sso/custom-sso.port";
import { createSsoRedirectUrlValidator } from "@backend/protocols/custom-sso/internal/redirect-url.validator";
import type { CustomSsoSubjectDeliveryCapability } from "@backend/protocols/custom-sso/internal/subject-delivery";
import type { CustomSsoAuthorizationOptions } from "@backend/protocols/custom-sso/protocol/authorization";
import { createCustomSsoAuthorization } from "@backend/protocols/custom-sso/protocol/authorization";
import type { CustomSsoOperationsOptions } from "@backend/protocols/custom-sso/protocol/operations";
import { createCustomSsoOperations } from "@backend/protocols/custom-sso/protocol/operations";
import { shouldPreserveCustomSsoSessionCookie } from "@backend/protocols/custom-sso/protocol-validation.error";
import { createRootSessionService } from "@backend/protocols/custom-sso/root-session";
import { createAuthorizationHandlers } from "@backend/surfaces/sso/routes/sso/authorization.handlers";
import { createCallbackHandler } from "@backend/surfaces/sso/routes/sso/callback.handler";
import {
  createLocalSessionAuthzHandler,
  createSubjectDeliveryHandler,
} from "@backend/surfaces/sso/routes/sso/delivery.handlers";
import {
  createLogoutHandler,
  createSsoEndpointsHandler,
  type SsoEndpointsOptions,
} from "@backend/surfaces/sso/routes/sso/sso.handlers";
import * as routes from "@backend/surfaces/sso/routes/sso/sso.routes";
import { CUSTOM_SSO_BASIC_SECURITY_SCHEME } from "@backend/surfaces/sso/routes/sso/sso.security";
import { createTokenHandler } from "@backend/surfaces/sso/routes/sso/token.handler";
import { createCustomSsoSubjectDeliveryRequestScope } from "@backend/surfaces/sso/services/sso/subject-delivery/custom-sso-subject-delivery-request-scope";
import {
  createPermittedClientSubjectProjectionService,
  type SubjectFactsSnapshot,
} from "@iam/contracts-core/subject-projection";

export interface CustomSsoCompositionOptions {
  authorization: Omit<CustomSsoAuthorizationOptions, "redirectUrls">;
  access: Pick<
    CustomSsoOperationsOptions,
    "credentials" | "tokenTtlSeconds" | "failureEffectTimeoutMs" | "business" | "managed"
  >;
  subjectFacts: { read: (subjectIdentifier: string) => Promise<SubjectFactsSnapshot | null> };
  operations: ReturnType<typeof createSubjectAccessOperations>;
  logger: Pick<CustomSsoLoggerPort, "warn">;
  loginEndpoint: string;
  retryAfterSeconds: number;
  clientAuthRateLimiter: CustomSsoClientAuthRateLimiter;
  trustProxy: boolean;
  listEnabledSsoRedirectTargets: Parameters<typeof createLogoutHandler>[0]["listEnabledSsoRedirectTargets"];
  endpoints?: SsoEndpointsOptions["config"];
}

export function createCustomSsoComposition(options: CustomSsoCompositionOptions) {
  const { kernel, clients, redis, namespace } = options.authorization;
  const { operations, retryAfterSeconds } = options;
  const projection = createPermittedClientSubjectProjectionService<SubjectAccessOperation>({
    subjectFacts: options.subjectFacts,
    assertPermission: (operation, subjectIdentifier) =>
      requireSubjectAccessOperation(operation).requirePermission(subjectIdentifier),
  });
  const redirectUrls = createSsoRedirectUrlValidator({ logger: options.logger });
  const customSso = createCustomSsoAuthorization({ ...options.authorization, redirectUrls });
  const customAccess = createCustomSsoOperations({
    ...options.access,
    redis,
    namespace,
    kernel,
    clients,
    projection,
  });
  const roots = createRootSessionService({
    logoutApplicationToken: (token, operation) => customAccess.forOperation(operation).logout(token),
    kernel,
    clients,
    projection,
  });
  const router = createRouter();
  const deliveryRouter = createRouter<PublicBindings>();
  router.openAPIRegistry.registerComponent(
    "securitySchemes",
    CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_SCHEME,
    CUSTOM_SSO_SESSION_AUTHORIZATION_SECURITY_DEFINITION,
  );
  router.openAPIRegistry.registerComponent("securitySchemes", CUSTOM_SSO_BASIC_SECURITY_SCHEME, {
    type: "http",
    scheme: "basic",
    description: "Basic username is the UTF-8 percent-encoded Client Code; password is the Custom SSO Client Secret.",
  });
  if (options.endpoints) {
    router.openapi(routes.endpointsConfiguration, createSsoEndpointsHandler({ config: options.endpoints }));
  }
  const handlers = createAuthorizationHandlers({
    authorization: customSso,
    operations,
    logger: options.logger,
    loginEndpoint: options.loginEndpoint,
    retryAfterSeconds,
  });
  router.openapi(routes.authorize, handlers.authorize);
  router.openapi(routes.loginGuard, handlers.loginGuard);
  router.openapi(routes.resume, handlers.resume);
  router.openapi(
    routes.logout,
    createLogoutHandler({
      config: {
        loginEndpoint: options.loginEndpoint,
        projectionRetryAfterSeconds: retryAfterSeconds,
        managedOrigins: options.endpoints ? [options.endpoints.ssoOrigin] : [],
      },
      clients,
      redirectUrls,
      listEnabledSsoRedirectTargets: options.listEnabledSsoRedirectTargets,
      logout: (token, allowApplicationToken) =>
        operations.run((operation) => roots.forOperation(operation).logout(token, allowApplicationToken)),
    }),
  );
  if (options.access.managed) {
    router.openapi(routes.callback, createCallbackHandler({ custom: customAccess, operations, retryAfterSeconds }));
  }
  // Protocol authentication and location precede form validation.
  router.openAPIRegistry.registerPath(routes.token);
  router.post(
    routes.token.path,
    sensitiveNoStore,
    createTokenHandler({
      custom: customAccess,
      operations,
      retryAfterSeconds,
      clientAuthRateLimiter: options.clientAuthRateLimiter,
      trustProxy: options.trustProxy,
    }),
  );
  deliveryRouter.openapi(
    routes.authz,
    createLocalSessionAuthzHandler({
      retryAfterSeconds,
      authorizeLocalSession: (token, client) =>
        operations.run((operation) => customAccess.forOperation(operation).authorizeLocalSession(token, client)),
    }),
  );
  const delivery = createCustomSsoSubjectDeliveryRequestScope();
  deliveryRouter.use(
    routes.userInfo.path,
    sensitiveNoStore,
    createPublicAuthenticationHandler<CustomSsoSubjectDeliveryCapability>({
      shouldPreserveSessionCookie: shouldPreserveCustomSsoSessionCookie,
      runWithAuthentication: (token, clientCode, deliver) =>
        operations.run(async (operation) => {
          const session = clientCode === "iam" ? roots : customAccess;
          const resolved = await session.forOperation(operation).resolvePublicAuthentication(token, clientCode);
          await deliver(resolved);
        }),
      runWithCapability: delivery.runWithCapability,
      retryAfterSeconds,
    }),
  );
  deliveryRouter.openapi(
    routes.userInfo,
    createSubjectDeliveryHandler({
      resolveUserInfoForRequest: delivery.resolveUserInfoForRequest,
      retryAfterSeconds,
    }),
  );
  router.route("/", deliveryRouter);
  return { router, customSso, customAccess, roots };
}
