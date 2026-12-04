import { createHash } from "node:crypto";
import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import { ClientSsoProtocol, ClientStatus, OidcClientType, OidcScope } from "@iam/contracts-core";

export const issuer = "https://iam.example/oidc";
export const redirectUri = "https://rp.example/cb";
export const codeVerifier = "fixture-verifier".repeat(4);

export function oidcClients(status: ClientStatus = ClientStatus.Enable): ClientSnapshotReader {
  return {
    async acquire(clientCode) {
      return {
        kind: "present",
        value: {
          clientCode,
          clientName: "OIDC application",
          status,
          ssoEnabled: true,
          admissionEnabled: false,
          admissionFilter: null,
          ssoConfig: {
            protocol: ClientSsoProtocol.Oidc,
            clientType: OidcClientType.Public,
            redirectUris: [redirectUri],
            postLogoutRedirectUris: [],
            allowedScopes: [OidcScope.OpenId],
          },
        },
      };
    },
  };
}

export function authorizationParameters(clientId: string) {
  return new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid",
    state: "original-state",
    code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
    code_challenge_method: "S256",
  });
}
