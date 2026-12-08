import { Buffer } from "node:buffer";
import {
  type ClientSnapshotReader,
  ClientSnapshotUnavailableError,
  type ClientSnapshotValue,
} from "@backend/identity/client-snapshot";
import {
  decodeCustomSsoClientCode,
  expireSessionCookies,
  GLOBAL_SESSION_COOKIE_NAME,
  mapRetryableUnavailableError,
} from "@backend/platform/http/http";
import {
  createSubjectAccessHttpAdapter,
  type SubjectAccessHttpRunOptions,
} from "@backend/platform/http/http/subject-access";
import type { createSsoRedirectUrlValidator } from "@backend/protocols/custom-sso/sso";
import { InvalidRedirectUriError, InvalidSsoClientError } from "@backend/protocols/custom-sso/sso";
import { ClientCodeSchema, ClientSsoProtocol, ClientStatus, isRootRelativeNavigation } from "@iam/contracts-core";
import * as resp from "@iam/contracts-core/http";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import type { SsoRouteHandler } from "./sso.type";

const subjectAccessHttp = createSubjectAccessHttpAdapter();

export interface SsoEndpointsOptions {
  config: {
    authorizationEndpoint: string;
    logoutEndpoint: string;
    thirdPartyOAEndpoint: string;
    ssoOrigin: string;
  };
}

function joinOriginPath(origin: string, path: string) {
  return `${origin.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export function createSsoEndpointsHandler({ config }: SsoEndpointsOptions) {
  const endpointsConfiguration: SsoRouteHandler<"endpointsConfiguration"> = async (c) => {
    return c.json(
      resp.ok({
        authorizationEndpoint: joinOriginPath(config.ssoOrigin, config.authorizationEndpoint),
        logoutEndpoint: joinOriginPath(config.ssoOrigin, config.logoutEndpoint),
        thirdPartyOAEndpoint: joinOriginPath(config.ssoOrigin, config.thirdPartyOAEndpoint),
      }),
      HttpStatusCodes.OK,
    );
  };

  return endpointsConfiguration;
}

type SsoRedirectTarget = Pick<ClientSnapshotValue, "clientCode" | "ssoConfig">;

interface LogoutHandlerOptions {
  config: {
    projectionRetryAfterSeconds: number;
    loginEndpoint: string;
    managedOrigins: readonly string[];
    cookieSecure: boolean;
  };
  clients: ClientSnapshotReader;
  listEnabledSsoRedirectTargets: () => Promise<readonly SsoRedirectTarget[]>;
  redirectUrls: ReturnType<typeof createSsoRedirectUrlValidator>;
  logout: (token: string | undefined, allowApplicationToken: boolean) => Promise<boolean>;
}

function parseAbsoluteLogoutRedirect(value: string): URL {
  if (
    !/^https?:\/\/[^/?#@]+(?:[/?#]|$)/iu.test(value) ||
    /[\s\\]/u.test(value) ||
    [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  ) {
    throw new InvalidRedirectUriError();
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new InvalidRedirectUriError();
  }
  if (url.username !== "" || url.password !== "") throw new InvalidRedirectUriError();
  return url;
}

async function acquireLogoutRedirectTargets(deps: LogoutHandlerOptions, client: string | undefined) {
  if (client === undefined) return await deps.listEnabledSsoRedirectTargets();

  const snapshot = await deps.clients.acquire(client);
  if (snapshot.kind === "absent" || snapshot.value.status !== ClientStatus.Enable || !snapshot.value.ssoEnabled) {
    return [];
  }
  return [snapshot.value];
}

const ROOT_RELATIVE_PLACEHOLDER_ORIGIN = "http://placeholder.invalid";

async function resolveLogoutRedirect(
  deps: LogoutHandlerOptions,
  { redirectUrl, client }: { redirectUrl?: string; client?: string },
) {
  if (redirectUrl === undefined || redirectUrl === "") return deps.config.loginEndpoint;
  if (isRootRelativeNavigation(redirectUrl)) {
    return new URL(redirectUrl, ROOT_RELATIVE_PLACEHOLDER_ORIGIN).href.slice(ROOT_RELATIVE_PLACEHOLDER_ORIGIN.length);
  }

  const normalizedClient = client === "" ? undefined : client;
  const url = parseAbsoluteLogoutRedirect(redirectUrl);
  if (deps.config.managedOrigins.includes(url.origin)) return url.href;

  let targets: readonly SsoRedirectTarget[];
  try {
    targets = await acquireLogoutRedirectTargets(deps, normalizedClient);
  } catch (error) {
    throw mapRetryableUnavailableError(normalizedClient === undefined ? new ClientSnapshotUnavailableError() : error, {
      retryAfterSeconds: deps.config.projectionRetryAfterSeconds,
    });
  }

  for (const { clientCode, ssoConfig } of targets) {
    if (ssoConfig?.protocol === ClientSsoProtocol.Oidc && ssoConfig.postLogoutRedirectUris.includes(redirectUrl)) {
      return url.href;
    }
    if (
      ssoConfig?.protocol === ClientSsoProtocol.CustomSso &&
      deps.redirectUrls.normalizeAllowed(clientCode, redirectUrl, ssoConfig.validRedirectUrls) !== null
    ) {
      return url.href;
    }
  }
  throw new InvalidRedirectUriError();
}

export function createLogoutHandler(deps: LogoutHandlerOptions) {
  const logout: SsoRouteHandler<"logout"> = async (c) => {
    const query = c.req.valid("query");
    const redirectUrl = await resolveLogoutRedirect(deps, query);
    const globalSessionCookie = getCookie(c, GLOBAL_SESSION_COOKIE_NAME);
    const sessionToken = globalSessionCookie ?? query.token;
    await runCustomSsoHttpBoundary(
      c,
      {
        clearCookiesOnInvalidSession: globalSessionCookie === undefined ? [] : [GLOBAL_SESSION_COOKIE_NAME],
        cookieSecure: deps.config.cookieSecure,
        retryAfterSeconds: deps.config.projectionRetryAfterSeconds,
      },
      () => deps.logout(sessionToken, globalSessionCookie === undefined),
    );
    expireSessionCookies(c, [GLOBAL_SESSION_COOKIE_NAME], { secure: deps.config.cookieSecure });
    return c.redirect(redirectUrl);
  };

  return logout;
}

async function runCustomSsoHttpBoundary<T>(
  context: Context,
  options: SubjectAccessHttpRunOptions & { readonly retryAfterSeconds: number },
  operation: () => Promise<T>,
) {
  try {
    return await subjectAccessHttp.run(context, options, operation);
  } catch (error) {
    throw mapRetryableUnavailableError(error, {
      retryAfterSeconds: options.retryAfterSeconds,
    });
  }
}

export function parseBasicClientCredentials(authorization: string | undefined) {
  if (authorization === undefined) throw new InvalidSsoClientError("非法Client");
  const match = /^Basic ([A-Z0-9+/]+={0,2})$/iu.exec(authorization);
  const encoded = match?.[1];
  if (encoded === undefined || encoded.length % 4 !== 0) throw new InvalidSsoClientError("非法Client");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) throw new InvalidSsoClientError("非法Client");

  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new InvalidSsoClientError("非法Client");
  }
  const separator = decoded.indexOf(":");
  if (separator <= 0 || separator === decoded.length - 1) throw new InvalidSsoClientError("非法Client");
  const clientCodeResult = ClientCodeSchema.safeParse(decodeCustomSsoClientCode(decoded.slice(0, separator)));
  if (!clientCodeResult.success) throw new InvalidSsoClientError("非法Client");
  return {
    clientCode: clientCodeResult.data,
    clientSecret: decoded.slice(separator + 1),
  };
}
