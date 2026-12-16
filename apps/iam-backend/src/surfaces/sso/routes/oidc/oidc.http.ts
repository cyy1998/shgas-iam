import type { createSubjectAccessOperations } from "@backend/identity/subject-access";
import { getRequestId, getTraceId } from "@backend/platform/http/core/request-context";
import {
  expireSessionCookies,
  GLOBAL_SESSION_COOKIE_NAME,
  parseHttpBasicAuthHeader,
} from "@backend/platform/http/http";
import type {
  OidcAuthorization,
  OidcAuthorizationResponse,
  OidcAuthorizationResult,
  OidcBrowserInput,
  OidcLogout,
  OidcLogoutEffect,
  OidcTokenClientAuthentication,
  OidcTokens,
  OidcUserInfo,
} from "@backend/protocols/oidc/sso";
import {
  OidcAuthorizationResponseSchema,
  OidcErrorSchema,
  OidcExchangeFailure,
  OidcIntrospectionResponseSchema,
  OidcLoginGuardSchema,
  OidcLogoutFailure,
  OidcProtocolError,
  OidcTokenResponseSchema,
} from "@backend/protocols/oidc/sso";
import { appendNavigationParameters, OidcTokenEndpointAuthMethod } from "@iam/contracts-core";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { Context } from "hono";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { ClientIpUnavailableError, requireClientIp } from "../client-ip";
import { redactRetiredLoginPath } from "../retired-login-path";

export interface OidcRequestContext {
  requestId: string;
  traceId: string | null;
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function parseAcceptQuality(parameters: readonly string[]) {
  for (const parameter of parameters) {
    const match = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/iu.exec(parameter.trim());
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return 1;
}

function prefersHtmlError(acceptHeader: string | undefined) {
  if (!acceptHeader) return false;
  let htmlQ = 0;
  let jsonExactQ: number | undefined;
  let jsonTypeWildcardQ: number | undefined;
  let wildcardQ: number | undefined;
  for (const range of acceptHeader.split(",")) {
    const [rawType, ...parameters] = range.split(";");
    const type = rawType?.trim().toLowerCase();
    if (!type) continue;
    const quality = parseAcceptQuality(parameters);
    if (type === "text/html") htmlQ = Math.max(htmlQ, quality);
    else if (type === "application/json") jsonExactQ = Math.max(jsonExactQ ?? 0, quality);
    else if (type === "application/*") jsonTypeWildcardQ = Math.max(jsonTypeWildcardQ ?? 0, quality);
    else if (type === "*/*") wildcardQ = Math.max(wildcardQ ?? 0, quality);
  }
  const jsonQ = jsonExactQ ?? jsonTypeWildcardQ ?? wildcardQ ?? 0;
  return htmlQ > 0 && htmlQ >= jsonQ;
}

function renderLocalError(c: Context, error: OidcProtocolError) {
  const { errorCode, description, status } = error;
  if (["/auth", "/resume", "/session/end", "/session/end/confirm"].some((path) => c.req.path.endsWith(path))) {
    c.header("Vary", "Accept", { append: true });
    if (prefersHtmlError(c.req.header("Accept"))) {
      c.header("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'");
      return c.html(
        `<!doctype html><html><head><meta charset="utf-8"><title>OIDC request failed</title></head><body><h1>OIDC request failed</h1><p>${escapeHtml(description)}</p></body></html>`,
        status,
      );
    }
  }
  return c.json(OidcErrorSchema.parse({ error: errorCode, error_description: description }), status);
}

function formActionSource(target: URL) {
  return target.origin === "null" ? target.protocol : target.origin;
}

function setCorsPreflightHeaders(c: Context, methods: string) {
  c.header("Access-Control-Allow-Methods", methods);
  c.header("Access-Control-Max-Age", "3600");
}

function publicDocumentPreflight(c: Context) {
  c.header("Cache-Control", "public, max-age=300");
  c.header("Pragma", undefined);
  c.header("Access-Control-Allow-Origin", "*");
  if (c.req.method === "OPTIONS") {
    setCorsPreflightHeaders(c, "GET");
    return c.body(null, HttpStatusCodes.NO_CONTENT);
  }
}

function endpointPreflight(c: Context, methods: string) {
  c.header("Vary", "Origin");
  const origin = c.req.header("Origin");
  if (origin && c.req.header("Access-Control-Request-Method")) {
    c.header("Access-Control-Allow-Origin", origin);
    setCorsPreflightHeaders(c, methods);
    const headers = c.req.header("Access-Control-Request-Headers");
    if (headers) c.header("Access-Control-Allow-Headers", headers);
  }
  return c.body(null, HttpStatusCodes.NO_CONTENT);
}

interface OidcDiscoveryOptions {
  issuer: string;
  authorization: OidcAuthorization;
  tokens?: OidcTokens;
  userInfo?: OidcUserInfo;
  logout?: OidcLogout;
}

function parseIssuer(value: string) {
  const issuerUrl = URL.parse(value);
  if (
    issuerUrl === null ||
    (issuerUrl.protocol !== "http:" && issuerUrl.protocol !== "https:") ||
    issuerUrl.href !== `${issuerUrl.origin}/oidc`
  ) {
    throw new Error("OIDC issuer must be an HTTP(S) URL with path /oidc and no credentials, query, or fragment");
  }
  return issuerUrl;
}

function oidcRequestId(c: Context) {
  return getRequestId(c) ?? c.req.header("x-request-id") ?? crypto.randomUUID();
}

function setOidcHeaders(c: Context, requestId: string) {
  c.header("X-Request-Id", requestId);
  c.header("Referrer-Policy", "no-referrer");
  c.header("Access-Control-Expose-Headers", "Retry-After, WWW-Authenticate");
}

function discoveryDocument(c: Context, options: OidcDiscoveryOptions, issuer: string) {
  return (
    publicDocumentPreflight(c) ??
    c.json({
      ...options.authorization.discovery(issuer),
      ...options.tokens?.discovery(issuer),
      ...options.logout?.discovery(issuer),
      ...(options.userInfo ? { userinfo_endpoint: `${issuer}/me` } : {}),
    })
  );
}

export function createOidcWellKnownRouter(options: OidcDiscoveryOptions) {
  const issuer = parseIssuer(options.issuer).href;
  const router = new Hono();
  router.on(["GET", "OPTIONS"], "/.well-known/oauth-authorization-server/oidc", (c) => {
    setOidcHeaders(c, oidcRequestId(c));
    return discoveryDocument(c, options, issuer);
  });
  return router;
}

interface OidcHttpOptions extends OidcDiscoveryOptions {
  trustProxy?: boolean;
  reportProtocolFailure?: (
    failure: OidcRequestContext & {
      errorCode: string;
      outcome: "protocol" | "unavailable";
      path: string;
      reason?: string;
      statusCode: number;
    },
  ) => void;
  reportLogoutEffect?: (effect: OidcLogoutEffect | OidcLogoutFailure, request: OidcRequestContext) => void;
  reportExchangeFailure?: (failure: OidcExchangeFailure, request: OidcRequestContext) => void;
  reportAdmissionDenied?: (clientCode: string, request: OidcRequestContext) => void;
  operations: ReturnType<typeof createSubjectAccessOperations>;
  loginEndpoint: string;
  secureCookies: boolean;
  rootSessionCookieSecure?: boolean;
  retryAfterSeconds?: number;
}

export function createOidcHttpRouter(options: OidcHttpOptions) {
  const { retryAfterSeconds = 3, rootSessionCookieSecure = options.secureCookies } = options;
  const issuerUrl = parseIssuer(options.issuer);
  const issuer = issuerUrl.href;
  const router = new Hono();
  const requestContexts = new WeakMap<Request, OidcRequestContext>();
  function requestContext(c: Context): OidcRequestContext {
    let value = requestContexts.get(c.req.raw);
    if (!value) {
      value = {
        requestId: oidcRequestId(c),
        traceId: getTraceId(c),
      };
      requestContexts.set(c.req.raw, value);
    }
    return value;
  }
  const cookieOptions = {
    path: "/oidc",
    httpOnly: true,
    sameSite: "Lax" as const,
    secure: options.secureCookies,
  };
  function clearGlobalSessionCookie(c: Context) {
    expireSessionCookies(c, [GLOBAL_SESSION_COOKIE_NAME], { secure: rootSessionCookieSecure });
  }
  function browser(c: Context): OidcBrowserInput {
    return {
      globalSessionToken: getCookie(c, GLOBAL_SESSION_COOKIE_NAME),
      browserBinding: getCookie(c, "oidc_interaction_binding"),
      completion: getCookie(c, "oidc_login_completion"),
    };
  }
  function respond(c: Context, response: OidcAuthorizationResponse, preserveRegisteredQuery = false) {
    const result = OidcAuthorizationResponseSchema.parse(response);
    const target = new URL(result.redirectUri);
    if (result.responseMode === "form_post") {
      const fields = Object.entries(result.parameters)
        .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
        .join("");
      c.header(
        "Content-Security-Policy",
        `default-src 'none'; script-src 'unsafe-inline'; form-action ${formActionSource(target)}; base-uri 'none'; frame-ancestors 'none'`,
      );
      return c.html(
        `<!doctype html><html><head><meta charset="utf-8"><title>Continue</title></head><body><form method="post" action="${escapeHtml(result.redirectUri)}">${fields}<noscript><button type="submit">Continue</button></noscript></form><script>document.forms[0].submit()</script></body></html>`,
      );
    }
    const parameters = new URLSearchParams(result.parameters);
    if (result.responseMode === "fragment") {
      target.hash = parameters.toString();
    } else if (
      preserveRegisteredQuery &&
      target.search &&
      Array.from(parameters.keys()).every((key) => !target.searchParams.has(key))
    ) {
      // Keep the registered query encoding when appending silent admission response fields.
      target.search += `&${parameters}`;
    } else {
      parameters.forEach((value, key) => {
        target.searchParams.set(key, value);
      });
    }
    return c.redirect(target.href, HttpStatusCodes.SEE_OTHER);
  }
  function result(c: Context, value: OidcAuthorizationResult) {
    if (value.kind === "denied") {
      options.reportAdmissionDenied?.(value.clientCode, requestContext(c));
      return respond(c, value.response, !("error_uri" in value.response.parameters));
    }
    if (value.clearGlobalSessionCookie) clearGlobalSessionCookie(c);
    if (value.kind === "response") return respond(c, value.response);
    // Expire the old, more specific Cookie before issuing its replacement.
    deleteCookie(c, "oidc_interaction_binding", cookieOptions);
    setCookie(c, "oidc_interaction_binding", value.browserBinding, { ...cookieOptions, path: "/", maxAge: value.ttl });
    return c.redirect(
      appendNavigationParameters(options.loginEndpoint, new URLSearchParams({ oidcReturn: value.handle })),
    );
  }
  router.use("*", async (c, next) => {
    setOidcHeaders(c, requestContext(c).requestId);
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    await next();
  });
  router.onError((error, c) => {
    if (error instanceof OidcLogoutFailure) options.reportLogoutEffect?.(error, requestContext(c));
    if (error instanceof OidcExchangeFailure) {
      options.reportExchangeFailure?.(error, requestContext(c));
      if (error.failure instanceof Error) error = error.failure;
    }
    if (error instanceof ClientIpUnavailableError) {
      error = new OidcProtocolError("temporarily_unavailable", error.message, 503);
    }
    if (error instanceof OidcProtocolError) {
      options.reportProtocolFailure?.({
        ...requestContext(c),
        errorCode: error.errorCode,
        outcome: error.status >= 500 ? "unavailable" : "protocol",
        path: redactRetiredLoginPath(c.req.path) ?? c.req.path,
        ...(error.reason === undefined ? {} : { reason: error.reason }),
        statusCode: error.status,
      });
      if (error.clearGlobalSessionCookie) clearGlobalSessionCookie(c);
      if (error.response) return respond(c, error.response);
      if (error.status === 503) c.header("Retry-After", String(retryAfterSeconds));
      if (error.status === 429 && error.retryAfterSeconds !== undefined)
        c.header("Retry-After", String(error.retryAfterSeconds));
      if (c.req.path.endsWith("/me") && (error.status === 400 || error.status === 401 || error.status === 403)) {
        c.header("WWW-Authenticate", `Bearer realm="${issuer}", error="${error.errorCode}"`);
      } else if (
        error.status === 401 &&
        ["/token", "/revoke", "/introspect"].some((path) => c.req.path.endsWith(path))
      ) {
        c.header("WWW-Authenticate", 'Basic realm="oidc"');
      }
      return renderLocalError(c, error);
    }
    options.reportProtocolFailure?.({
      ...requestContext(c),
      errorCode: "temporarily_unavailable",
      outcome: "unavailable",
      path: redactRetiredLoginPath(c.req.path) ?? c.req.path,
      statusCode: 503,
    });
    // Unknown dependency outcomes stay local and preserve the recoverable browser cookies.
    c.header("Retry-After", String(retryAfterSeconds));
    return renderLocalError(
      c,
      new OidcProtocolError("temporarily_unavailable", "OIDC service unavailable", HttpStatusCodes.SERVICE_UNAVAILABLE),
    );
  });
  router.on(["GET", "OPTIONS"], ["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server"], (c) =>
    discoveryDocument(c, options, issuer),
  );
  if (options.logout) {
    const logout = options.logout;
    const logoutCookies = { ...cookieOptions, path: "/oidc/session/end" };
    const logoutBrowser = (c: Context) => ({
      globalSessionToken: getCookie(c, GLOBAL_SESSION_COOKIE_NAME),
      binding: getCookie(c, "oidc_logout_binding"),
      handle: getCookie(c, "oidc_logout_request"),
    });
    async function logoutParameters(c: Context) {
      if (c.req.method === "GET") return new URL(c.req.url).searchParams;
      if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") {
        throw new OidcProtocolError("invalid_request", "Logout POST requires form encoding");
      }
      return new URLSearchParams(await c.req.text());
    }
    router.on(["GET", "POST"], "/session/end", async (c) => {
      const parameters = await logoutParameters(c);
      const value = await options.operations.run((operation) =>
        logout.forOperation(operation, issuer).begin(parameters, logoutBrowser(c)),
      );
      if (value.kind === "redirect") {
        options.reportLogoutEffect?.(value.effect, requestContext(c));
        if (value.clearGlobalSessionCookie) clearGlobalSessionCookie(c);
        return c.redirect(value.redirectUri, HttpStatusCodes.SEE_OTHER);
      }
      setCookie(c, "oidc_logout_binding", value.binding, { ...logoutCookies, maxAge: value.ttl });
      setCookie(c, "oidc_logout_request", value.handle, { ...logoutCookies, maxAge: value.ttl });
      const formAction = value.redirectUri === null ? issuerUrl.origin : formActionSource(new URL(value.redirectUri));
      c.header(
        "Content-Security-Policy",
        `default-src 'none'; form-action 'self' ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
      );
      const prompt =
        value.clientName === null
          ? "Do you want to sign out of IAM?"
          : `${escapeHtml(value.clientName)} requested to sign you out of IAM. Do you want to sign out?`;
      return c.html(
        `<!doctype html><html><head><meta charset="utf-8"><title>Sign out</title></head><body><h1>Sign out</h1><p>${prompt}</p><form id="op.logoutForm" method="post" action="/oidc/session/end/confirm"><input type="hidden" name="xsrf" value="${escapeHtml(value.xsrf)}"><button type="submit" name="logout" value="yes">Yes, sign me out</button><button type="submit">No, stay signed in</button></form></body></html>`,
      );
    });
    router.post("/session/end/confirm", async (c) => {
      const parameters = await logoutParameters(c);
      const value = await options.operations.run((operation) =>
        logout.forOperation(operation, issuer).confirm(parameters, logoutBrowser(c)),
      );
      options.reportLogoutEffect?.(value.effect, requestContext(c));
      if (value.clearGlobalSessionCookie) clearGlobalSessionCookie(c);
      deleteCookie(c, "oidc_logout_binding", logoutCookies);
      deleteCookie(c, "oidc_logout_request", logoutCookies);
      return c.redirect(value.redirectUri, HttpStatusCodes.SEE_OTHER);
    });
    router.get("/session/end/success", (c) =>
      c.html(
        '<!doctype html><html><head><meta charset="utf-8"><title>IAM</title></head><body><p>The request is complete. You may close this window.</p></body></html>',
      ),
    );
    router.get("/session/end/cancelled", (c) =>
      c.html(
        '<!doctype html><html><head><meta charset="utf-8"><title>Sign out cancelled</title></head><body><h1>Sign out cancelled</h1><p>You are still signed in to IAM. You may close this window.</p></body></html>',
      ),
    );
  }
  if (options.userInfo) {
    const userInfo = options.userInfo;
    router.options("/me", (c) => endpointPreflight(c, "GET, POST"));
    router.on(["GET", "POST"], "/me", async (c) => {
      c.header("Vary", "Origin");
      const query = new URL(c.req.url).searchParams;
      if (query.has("access_token")) {
        throw new OidcProtocolError("invalid_request", "Access Tokens must not be provided via query parameter");
      }
      const form =
        c.req.method === "POST" &&
        c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() === "application/x-www-form-urlencoded"
          ? new URLSearchParams(await c.req.text())
          : new URLSearchParams();
      const authorization = c.req.header("Authorization");
      if (
        form.getAll("access_token").length > 1 ||
        form.getAll("scope").length > 1 ||
        query.getAll("scope").length > 1 ||
        (authorization !== undefined && form.has("access_token"))
      ) {
        throw new OidcProtocolError("invalid_request", "Access Token must use one authentication mechanism");
      }
      let bearer = form.get("access_token");
      if (authorization !== undefined) {
        bearer = /^Bearer (\S+)$/iu.exec(authorization)?.[1] ?? null;
        if (!bearer) throw new OidcProtocolError("invalid_request", "Invalid Bearer authorization header");
      }
      if (!bearer) {
        c.header("WWW-Authenticate", `Bearer realm="${issuer}"`);
        return c.body(null, HttpStatusCodes.UNAUTHORIZED);
      }
      const origin = c.req.header("Origin");
      return await options.operations.run(async (operation) =>
        c.json(
          await userInfo
            .forOperation(operation, issuer)
            .read(bearer, origin, () => c.header("Access-Control-Allow-Origin", origin)),
        ),
      );
    });
  }
  if (options.tokens) {
    const tokens = options.tokens;
    router.on(["GET", "OPTIONS"], "/jwks", (c) => {
      return publicDocumentPreflight(c) ?? c.json(tokens.jwks());
    });
    async function parseClientForm(c: Context, endpoint: "token" | "revoke" | "introspect") {
      if (endpoint !== "introspect") c.header("Vary", "Origin");
      const authorization = c.req.header("Authorization");
      const formEncoded =
        c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() === "application/x-www-form-urlencoded";
      const parameters = formEncoded ? new URLSearchParams(await c.req.text()) : undefined;
      if (endpoint === "introspect" && authorization === undefined && !parameters?.has("client_secret")) {
        throw new OidcProtocolError("invalid_client", "Client authentication is required", 401);
      }
      if (!parameters) throw new OidcProtocolError("invalid_request", "Token POST requires form encoding");
      let clientId = parameters.get("client_id") ?? "";
      let clientSecret: string | undefined;
      let authentication = OidcTokenEndpointAuthMethod.None;
      const formSecrets = parameters.getAll("client_secret");
      if (authorization !== undefined && formSecrets.length > 0) {
        throw new OidcProtocolError("invalid_request", "Multiple client authentication methods are not allowed");
      }
      if (formSecrets.length > 1) throw new OidcProtocolError("invalid_request", "Duplicate parameter: client_secret");
      if (authorization !== undefined) {
        const basic = parseHttpBasicAuthHeader(authorization, { formDecodeUsername: true, formDecodePassword: true });
        if (!basic) throw new OidcProtocolError("invalid_client", "Invalid client authentication", 401);
        if (clientId && clientId !== basic.username) {
          throw new OidcProtocolError("invalid_request", "Invalid client authentication");
        }
        clientId = basic.username;
        clientSecret = basic.password;
        authentication = OidcTokenEndpointAuthMethod.ClientSecretBasic;
      } else if (formSecrets.length === 1) {
        clientSecret = formSecrets[0];
        if (!clientSecret) throw new OidcProtocolError("invalid_request", "Invalid client authentication");
        authentication = OidcTokenEndpointAuthMethod.ClientSecretPost;
      }
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject ASCII control characters in credentials.
      const control = /[\x00-\x1F\x7F]/u;
      if (control.test(clientId) || (clientSecret && control.test(clientSecret))) {
        throw new OidcProtocolError("invalid_request", "Invalid client authentication");
      }
      if (!clientId) throw new OidcProtocolError("invalid_request", "client_id is required");
      const known =
        endpoint === "token"
          ? ["client_id", "code", "grant_type", "redirect_uri", "code_verifier", "refresh_token", "scope"]
          : ["client_id", "token", "token_type_hint"];
      const invalidParameters = known.some((key) => parameters.getAll(key).length > 1);
      const origin = endpoint === "introspect" ? undefined : c.req.header("Origin");
      const clientAuthentication: OidcTokenClientAuthentication =
        authentication === OidcTokenEndpointAuthMethod.None
          ? { authentication }
          : { authentication, clientSecret, clientIp: requireClientIp(c, options.trustProxy ?? true) };
      return {
        parameters,
        client: {
          ...clientAuthentication,
          clientId,
          invalidParameters,
          origin,
          allowOrigin: () => c.header("Access-Control-Allow-Origin", origin),
        },
      };
    }
    async function tokenTarget(c: Context, endpoint: "revoke" | "introspect") {
      const { parameters, client } = await parseClientForm(c, endpoint);
      return {
        ...client,
        token: parameters.get("token") ?? undefined,
        tokenTypeHint: parameters.get("token_type_hint") ?? undefined,
      };
    }
    router.options("/revoke", (c) => endpointPreflight(c, "POST"));
    router.post("/revoke", async (c) => {
      const input = await tokenTarget(c, "revoke");
      await options.operations.run((operation) => tokens.forOperation(operation, issuer).revoke(input));
      return c.body(null, HttpStatusCodes.OK);
    });
    router.post("/introspect", async (c) => {
      const input = await tokenTarget(c, "introspect");
      const response = await options.operations.run((operation) =>
        tokens.forOperation(operation, issuer).introspect(input),
      );
      return c.json(OidcIntrospectionResponseSchema.parse(response));
    });
    router.options("/token", (c) => endpointPreflight(c, "POST"));
    router.post("/token", async (c) => {
      const { parameters, client } = await parseClientForm(c, "token");
      return await options.operations.run((operation) =>
        tokens.forOperation(operation, issuer).exchange(
          {
            ...client,
            code: parameters.get("code") ?? undefined,
            grantType: parameters.get("grant_type") ?? "",
            refreshToken: parameters.get("refresh_token") ?? undefined,
            scope: parameters.get("scope") ?? undefined,
            redirectUri: parameters.get("redirect_uri") ?? undefined,
            codeVerifier: parameters.get("code_verifier") ?? undefined,
          },
          (value) => c.json(OidcTokenResponseSchema.parse(value)),
        ),
      );
    });
  }
  router.on(["GET", "POST"], "/auth", async (c) => {
    let parameters = new URL(c.req.url).searchParams;
    if (c.req.method === "POST") {
      if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") {
        throw new OidcProtocolError("invalid_request", "Authorization POST requires form encoding");
      }
      parameters = new URLSearchParams(await c.req.text());
    }
    return result(
      c,
      await options.operations.run((operation) =>
        options.authorization.forOperation(operation, issuer).authorize(parameters, browser(c)),
      ),
    );
  });
  router.get("/login-guard", async (c) => {
    const value = await options.operations.run((operation) =>
      options.authorization
        .forOperation(operation, issuer)
        .checkLoginContinuation(c.req.query("oidcReturn") ?? "", browser(c)),
    );
    if (value.clearGlobalSessionCookie) clearGlobalSessionCookie(c);
    if (value.decision === "login")
      setCookie(c, "oidc_login_completion", value.completion, { ...cookieOptions, maxAge: value.ttl });
    return c.json(
      OidcLoginGuardSchema.parse({
        decision: value.decision,
        clientCode: value.clientCode,
        clientName: value.clientName,
        ...(value.decision === "login" && value.reauth ? { reauth: true } : {}),
      }),
    );
  });
  router.get("/resume", async (c) => {
    const value = await options.operations.run((operation) =>
      options.authorization.forOperation(operation, issuer).resume(c.req.query("oidcReturn") ?? "", browser(c)),
    );
    if (value.kind === "denied" || (value.kind === "response" && "code" in value.response.parameters))
      deleteCookie(c, "oidc_login_completion", cookieOptions);
    return result(c, value);
  });
  return router;
}
