import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { RevocationResult, SessionKernel } from "@backend/identity/session-kernel/core";
import { ClientCodeSchema, ClientSsoProtocol } from "@iam/contracts-core";
import { z } from "zod";
import { OidcProtocolError } from "./errors";
import type { OidcProtocolStores } from "./ports";
import type { OidcHintVerificationPort } from "./signing";
import { digest, randomHandle } from "./wire";

export interface OidcLogoutCoreOptions {
  kernel: SessionKernel;
  clients: ClientSnapshotReader;
  verification: OidcHintVerificationPort;
  confirmationTtlSeconds: number;
}
export interface OidcLogoutBrowser {
  globalSessionToken?: string;
  binding?: string;
  handle?: string;
}
export interface OidcLogoutEffect {
  choice: "confirm" | "cancel";
  revocation: RevocationResult | null;
}
export type OidcLogoutBeginResult =
  | {
      kind: "redirect";
      redirectUri: string;
      clearGlobalSessionCookie: boolean;
      effect: OidcLogoutEffect;
      uiLocales?: string;
    }
  | {
      kind: "confirm";
      handle: string;
      xsrf: string;
      binding: string;
      ttl: number;
      redirectUri: string | null;
      clientName: string | null;
      clearGlobalSessionCookie: boolean;
    };
export class OidcLogoutFailure extends Error {
  constructor(readonly revocation: RevocationResult) {
    super("OIDC logout could not be confirmed");
  }
}
function invalid(description: string): never {
  throw new OidcProtocolError("invalid_request", description);
}

function logoutRedirect(redirectUri: string | null, state: string | null) {
  if (redirectUri === null) return "/oidc/session/end/success";
  const target = new URL(redirectUri);
  if (state !== null) target.searchParams.set("state", state);
  return target.href;
}

export function createOidcLogoutCore(options: OidcLogoutCoreOptions, store: OidcProtocolStores["logout"]) {
  const ttl = z.number().int().positive().parse(options.confirmationTtlSeconds);
  return {
    forIssuer(issuer: string) {
      async function client(clientId: string) {
        if (!ClientCodeSchema.safeParse(clientId).success) invalid("Invalid client_id");
        const result = await options.clients.acquire(clientId);
        if (result.kind !== "present" || result.value.clientCode !== clientId)
          throw new OidcProtocolError("invalid_client", "Unknown client");
        // Logout remains available during Maintenance and SSO disablement.
        if (result.value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc)
          throw new OidcProtocolError("invalid_client", "Client is not configured for OIDC");
        return { ssoConfig: result.value.ssoConfig, clientName: result.value.clientName };
      }
      return {
        async begin(parameters: URLSearchParams, browser: OidcLogoutBrowser): Promise<OidcLogoutBeginResult> {
          for (const key of [
            "id_token_hint",
            "client_id",
            "post_logout_redirect_uri",
            "state",
            "ui_locales",
            "logout_hint",
          ]) {
            if (parameters.getAll(key).length > 1) invalid(`Duplicate parameter: ${key}`);
          }
          const token = parameters.get("id_token_hint");
          const redirectUri = parameters.get("post_logout_redirect_uri");
          const state = parameters.get("state");
          const uiLocales = parameters.get("ui_locales") || undefined;
          let clientId = parameters.get("client_id");
          let hint: Awaited<ReturnType<typeof options.verification.verifyLogoutHint>> | null = null;
          if (token !== null) {
            if (!token) invalid("Invalid id_token_hint");
            try {
              hint = await options.verification.verifyLogoutHint(token, issuer);
            } catch {
              invalid("Invalid id_token_hint");
            }
            if (clientId !== null && clientId !== hint.clientId) invalid("client_id does not match id_token_hint");
            clientId = hint.clientId;
          }
          if (redirectUri !== null && !clientId)
            invalid("id_token_hint or client_id is required for post_logout_redirect_uri");
          const loadedClient = clientId !== null ? await client(clientId) : null;
          if (redirectUri !== null && !loadedClient?.ssoConfig.postLogoutRedirectUris.includes(redirectUri))
            invalid("post_logout_redirect_uri must exactly match a registered URI");
          return options.kernel.run(async (sessions): Promise<OidcLogoutBeginResult> => {
            const observed = browser.globalSessionToken
              ? await sessions.findLogoutTarget(browser.globalSessionToken, "root")
              : null;
            if (observed && hint && hint.subjectIdentifier !== observed.subjectIdentifier)
              invalid("id_token_hint does not match the current session");

            if (
              !observed ||
              (hint?.sid !== undefined && observed.matchesExternalSid(issuer, hint.clientId, hint.sid))
            ) {
              const revocation = observed ? await observed.revoke("oidc_logout") : null;
              if (revocation?.status === "unknown") throw new OidcLogoutFailure(revocation);
              return {
                kind: "redirect",
                redirectUri: logoutRedirect(redirectUri, state),
                clearGlobalSessionCookie: Boolean(browser.globalSessionToken),
                effect: { choice: "confirm", revocation },
                ...(uiLocales ? { uiLocales } : {}),
              };
            }

            const binding = randomHandle();
            const saved = await store.save(
              {
                issuer,
                clientId,
                hint: hint && token ? { digest: digest(token), subjectIdentifier: hint.subjectIdentifier } : null,
                redirectUri,
                state,
                ...(uiLocales ? { uiLocales } : {}),
              },
              binding,
              ttl,
            );
            return {
              kind: "confirm",
              ...saved,
              binding,
              ttl,
              redirectUri,
              clientName: loadedClient?.clientName ?? null,
              clearGlobalSessionCookie: false,
            };
          });
        },
        async confirm(
          parameters: URLSearchParams,
          browser: OidcLogoutBrowser,
          restoreUiLocales?: (uiLocales: string) => void,
        ) {
          for (const key of ["xsrf", "logout"]) {
            if (parameters.getAll(key).length > 1) invalid(`Duplicate parameter: ${key}`);
          }
          const { handle = "", binding = "" } = browser;
          const saved = await store.read(handle, binding, parameters.get("xsrf") ?? "");
          if (!saved || saved.value.issuer !== issuer) invalid("Logout request is invalid or expired");
          if (saved.value.uiLocales) restoreUiLocales?.(saved.value.uiLocales);
          const confirmed = parameters.get("logout") === "yes";
          return options.kernel.run(async (sessions) => {
            const observed =
              confirmed && browser.globalSessionToken
                ? await sessions.findLogoutTarget(browser.globalSessionToken, "root")
                : null;
            const subjectMismatch =
              saved.value.hint !== null &&
              observed !== null &&
              saved.value.hint.subjectIdentifier !== observed.subjectIdentifier;
            if (confirmed && !subjectMismatch && saved.value.clientId) await client(saved.value.clientId);
            if (!(await store.consume(handle, binding, parameters.get("xsrf") ?? "")))
              invalid("Logout request has already been used");
            if (subjectMismatch) invalid("id_token_hint does not match the current session");
            const uiLocales = saved.value.uiLocales ? { uiLocales: saved.value.uiLocales } : {};
            if (!confirmed) {
              return {
                redirectUri: "/oidc/session/end/cancelled",
                clearGlobalSessionCookie: false,
                effect: { choice: "cancel", revocation: null } satisfies OidcLogoutEffect,
                ...uiLocales,
              };
            }
            const revocation = observed ? await observed.revoke("oidc_logout") : null;
            if (revocation?.status === "unknown") {
              throw new OidcLogoutFailure(revocation);
            }
            return {
              redirectUri: logoutRedirect(saved.value.redirectUri, saved.value.state),
              clearGlobalSessionCookie: true,
              effect: { choice: "confirm", revocation } satisfies OidcLogoutEffect,
              ...uiLocales,
            };
          });
        },
      };
    },
    discovery: (issuer: string) => ({
      end_session_endpoint: `${issuer}/session/end`,
      backchannel_logout_supported: true,
      backchannel_logout_session_supported: true,
    }),
  };
}
export type OidcLogout = ReturnType<typeof createOidcLogoutCore>;
