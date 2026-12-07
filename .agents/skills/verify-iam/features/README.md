# IAM verification map

This directory is the maintained source for verifying the user-facing behavior of IAM. Read this index before driving the app, then follow the matching feature file as the recipe.

## Baseline preconditions

- Launch an isolated IAM stack with `.agents/skills/verify-iam/scripts/verify-iam.ts launch --skip-build` (or rebuild first via `build-images` when verifying code changes) and record `CTX=<contextPath>`.
- Run `.agents/skills/verify-iam/scripts/verify-iam.ts doctor --context "$CTX"` and require `"ok": true` with all 15 services healthy and all dual-entry routes passing.
- Seeded baseline accounts from `launch`:
  - Admin user: `${adminUsername}` / `${adminPassword}` (no phone bound initially, so first login shows the phone-binding prompt with a `跳过` button; bound to WeCom stub member).
  - SMS-binding user: `e2e-wecom-sms` / `${adminPassword}` with mobile `13800005558` already bound.
  - Delegatee user: `${delegateeUsername}` / `${adminPassword}` (no phone bound initially).
  - Unbound user: `${unboundUsername}` / `${adminPassword}`.
- Seeded baseline clients: `iam` (Portal Custom SSO), `iam-admin` (Admin Custom SSO), `${customSsoClientCode}` (SSO initially disabled), `${customSsoClientCode}-dual` (Custom SSO enabled on both external and internal origins), `${oidcClientCode}` (Public PKCE OIDC RP), and `${internalClientCode}` (Internal API key `${internalApiKey}`).
- Never drive the developer's local `shgas-iam-*` containers or `iam-test-infra`.

## Driving conventions

- Start every recipe from the clean baseline state: run `.agents/skills/verify-iam/scripts/verify-iam.ts reset --context "$CTX"` between features or after mutations.
- Prefer ARIA roles, labels, placeholders, and exact route paths over CSS selectors or coordinates.
- Both `/portal/*` and `/iam-admin/*` use React lazy routes (`Suspense fallback={null}`); always wait for a visible tab, heading, or button (`expect-visible`) after `goto` or `wait-url` before taking an `aria-snapshot` or `screenshot`.
- Always drive browser flows through `.agents/skills/verify-iam/scripts/verify-iam.ts browser` (or `spec`) so Chromium resolves `external.iam.localhost` and `internal.iam.localhost` to `127.0.0.1` and pins the WeCom test certificate.
- Always drive HTTP probes through `.agents/skills/verify-iam/scripts/verify-iam.ts http` so requests connect to `127.0.0.1` with the exact `Host` authority instead of failing on OS DNS.
- Keep proof artifacts under `test-results/verify-iam/<run-id>/<feature>/` and verify they survive `cleanup`.

## Proof and skip reporting

- Capture the user action transcript (`transcript.json`), an ARIA snapshot (`.aria.txt`), and a screenshot (`.png`) for UI journeys, plus real HTTP/JSON responses for API and Worker side effects.
- Confirm mutations from a second user-facing view (for example: `/api/iam/sso/user-info` after login, `/api/iam/internal/organizations/search-dsl` after Admin org creation, or `401` on an old session after password recovery).
- Record the feature ID and entry point used with every artifact.
- If a precondition is missing in seed data or an entry point cannot be reached, report the failure with the exact command and unmet precondition and record it in that feature's `Gotchas` — never weaken the journey to make it pass.
- Do not claim an untested entry point is verified through a different path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, followed by exactly four H2 sections in this order:

1. `Sub-features` — short IDs with one line per behavior.
2. `How to get to it (user POV)` — every user entry point.
3. `Driving it with verify-iam` — starts with `Preconditions:` and pairs each user action with an exact command and observable result.
4. `Gotchas` — real traps observed in this repo that can waste or invalidate a run.

Keep implementation internals out of the feature files; name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [SSO Portal login](./sso-portal-login.md) covers password login, SMS code login, post-login phone prompt (`跳过` / bind), root session cookies, and `/api/iam/sso/user-info` verification.
- [Admin client & Custom SSO](./admin-client-sso.md) covers Admin Console sign-in, client Maintenance toggle, Custom SSO protocol setup/enable/disable, authorization code exchange, `user-info` / `authz`, and session revocation.
- [Directory organization sync](./directory-org-sync.md) covers Admin organization creation in the UI, async Worker publication to Organization Document, Internal Filter DSL search readback, and subject deactivation enforcement.
- [OIDC Authorization Code + PKCE](./oidc-authorization-code.md) covers `/oidc/auth` redirect to Portal login, PKCE code exchange at `/oidc/token`, `/oidc/me` UserInfo claims, Maintenance `503` behavior, and `/oidc/session/end` logout.
- [Two-step password recovery](./password-recovery.md) covers `/portal/reset-password` username lookup, masked mobile confirmation, SMS code delivery, password reset, immediate revocation of the old session (`401`), and login with the new password.
