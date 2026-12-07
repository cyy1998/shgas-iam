# OIDC Authorization Code + PKCE

OIDC Authorization Code + PKCE lets a public relying party redirect a user to `/oidc/auth`, authenticate through `/portal/login`, receive a single-use authorization `code`, exchange it with PKCE `S256` verification at `/oidc/token`, fetch user claims at `/oidc/me`, and terminate the session at `/oidc/session/end`.

## Sub-features

- `oidc-discovery` serves OpenID Connect metadata at `/oidc/.well-known/openid-configuration` and signing keys at `/oidc/jwks`.
- `oidc-auth-pkce` redirects an unauthenticated browser from `/oidc/auth` to `/portal/login`, sets the `oidc_interaction_binding` cookie, returns a `code` and `state` to the registered `redirect_uri`, and rejects mismatched PKCE verifiers or code replay with `400 invalid_grant`.
- `oidc-userinfo-claims` exchanges a valid code for `access_token` and `id_token`, returns `sub` and `preferred_username` from `/oidc/me`, and omits heavy/non-ID-token claims (`iam:employments`, `iam:authorization`) from the ID token.
- `oidc-logout` ends the session via `/oidc/session/end` and verifies `/oidc/me` subsequently rejects the old `access_token` with `401 invalid_token`.

## How to get to it (user POV)

- Discover endpoints at `GET /oidc/.well-known/openid-configuration`.
- Start login from an OIDC client by navigating the browser to `/oidc/auth?client_id=<clientCode>&redirect_uri=<redirectUri>&response_type=code&scope=openid+profile+iam:employments&code_challenge=<s256>&code_challenge_method=S256&nonce=<nonce>&state=<state>`.
- Exchange the returned `code` via `POST /oidc/token`, call `GET /oidc/me` with `Authorization: Bearer <access_token>`, and sign out via `/oidc/session/end`.

## Driving it with verify-iam

Preconditions:

- Isolated IAM stack is running and `.agents/skills/verify-iam/scripts/verify-iam.ts doctor --context "$CTX"` returns `"ok": true`.
- Baseline state was freshly launched or restored via `.agents/skills/verify-iam/scripts/verify-iam.ts reset --context "$CTX"`.
- Seeded public PKCE client `${oidcClientCode}` is enabled with redirect URI `${oidcRedirectUri}` and post-logout redirect URI `${oidcPostLogoutRedirectUri}`.

- **Verify OIDC discovery document through APISIX.** Run:
  ```bash
  .agents/skills/verify-iam/scripts/verify-iam.ts http \
    --context "$CTX" \
    GET /oidc/.well-known/openid-configuration \
    --save test-results/verify-iam/proof/oidc-pkce/01-discovery.json
  ```
  Response is HTTP `200` with `issuer` equal to `${origin}/oidc` (and `${internalOrigin}/oidc` when called with `--entry internal`).
- **Run the complete OIDC PKCE, Maintenance, UserInfo, and logout journey.** Run:
  ```bash
  .agents/skills/verify-iam/scripts/verify-iam.ts spec \
    --context "$CTX" \
    --spec specs/container/oidc-pkce.spec.ts \
    --evidence-dir test-results/verify-iam/proof/oidc-pkce
  ```
  Playwright verifies Admin Maintenance (`503 temporarily_unavailable` on `/oidc/auth` and `/oidc/me`), browser login via `/portal/login`, `oidc_interaction_binding` HttpOnly cookie, PKCE mismatch burning the authorization code (`400 invalid_grant`), fresh token issuance, `/oidc/me` claim readback, ID token claim boundary checks, and `/oidc/session/end` logout invalidating the access token (`401 invalid_token`).
- **Verify dual-entry issuer isolation (optional cross-entry check).** Run `.agents/skills/verify-iam/scripts/verify-iam.ts http --context "$CTX" --entry internal GET /oidc/.well-known/openid-configuration --save test-results/verify-iam/proof/oidc-pkce/02-internal-discovery.json` and confirm `issuer === "${internalOrigin}/oidc"`.

## Gotchas

- Each `sso-api` instance binds a single fixed OIDC issuer (`external.iam.localhost` vs `internal.iam.localhost`); mixing cookies or tokens across external and internal origins fails by design.
- A failed PKCE verification at `/oidc/token` burns the authorization code immediately; retrying `/oidc/token` with the same code and the correct verifier still returns `400 invalid_grant` and requires a fresh `/oidc/auth` round-trip.
- `/oidc/session/end` renders an HTML confirmation form with an `xsrf` token; programmatic logout must POST both `logout=yes` and the parsed `xsrf` value using the same browser cookie jar.
