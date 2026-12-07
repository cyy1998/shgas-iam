---
name: verify-iam
description: "Drive and prove real user-facing behavior of the IAM system (SSO Portal /portal/*, Admin Console /iam-admin/*, OIDC/Custom SSO/Internal/Delegation APIs, APISIX gateway, and Worker publication) inside an isolated ephemeral container stack. Use whenever you need live proof for a bug fix, feature change, protocol/cookie flow, or UI/Worker behavior in this repo."
---

# Verify IAM

This skill drives an isolated, full-stack IAM instance behind APISIX (PostgreSQL, Redis, etcd, APISIX, `e2e-stubs`, Worker, `auth-api`, `sso-api`, `integration-api`, `admin-api`, `gateway-api`, `admin`, `sso`, plus `auth-api-internal` and `sso-api-internal` for dual-entry isolation).

- **Primary surface:** Web UI behind APISIX dual-entry hostnames — **SSO Portal** (`/portal/login`, `/portal/reset-password`, `/portal/userInfo`) and **Admin Console** (`/iam-admin/users`, `/iam-admin/organizations`, `/iam-admin/clients`, `/iam-admin/roles`, `/iam-admin/delegations`, `/iam-admin/sessions`, `/iam-admin/audit-logs`), accessed via `external.iam.localhost:<httpPort>` and `internal.iam.localhost:<httpPort>`.
- **Secondary surfaces:** Protocol & M2M HTTP APIs (`/sso/*`, `/oidc/*`, `/api/iam/auth/*`, `/api/iam/sso/*`, `/api/iam/internal/*`, `/api/iam/delegations/*`, `/api/iam/rpc/*`), Gateway publishing API (`apps/gateway`), async Worker (`UserDocument` / `OrganizationDocument` publication), and Ops CLI (`dist/ops/index.js`).
- **Isolation guarantee:** Every launch creates a unique Docker Compose project `iam-e2e-<uuid>` on newly allocated loopback ports (`127.0.0.1`). **Never** drive the developer's local `shgas-iam-*` stack (ports `30011`–`30018`, `5432`, `6390`) or `iam-test-infra` (`55432`, `56379`, `59180`). Two `verify-iam` instances can run side by side only if host CPU/RAM permits, but prefer serial runs on one host.

Before driving any feature, read the feature map index at [`features/README.md`](features/README.md) and the matching feature file.

## Launch

Start a clean, migrated, seeded, and route-published IAM stack from an empty database:

```bash
# If you edited source code, rebuild the 6 local images first (or omit --skip-build on launch):
.agents/skills/verify-iam/scripts/verify-iam.ts build-images

# Launch an isolated stack using the :local images (~25-35s) and save its summary JSON:
.agents/skills/verify-iam/scripts/verify-iam.ts launch --skip-build \
  --summary test-results/verify-iam/current-launch.json
```

What `launch` does before returning:
1. Starts empty `postgres`, `redis`, `apisix-etcd`, `apisix`, and `e2e-stubs` containers on ephemeral loopback ports.
2. Runs `pnpm --filter @iam/backend db:migrate` against the new PostgreSQL instance.
3. Starts `worker`, seeds baseline fixtures (`seedE2EScenario`: admin, delegatee, unbound, and SMS-binding users; root org & position; `iam`, `iam-admin`, `e2e-custom-*`, `e2e-internal-*`, and `e2e-oidc-*` clients), and captures PostgreSQL + Redis snapshots for fast `reset`.
4. Starts all 9 application services (`auth-api`, `sso-api`, `integration-api`, `admin-api`, `gateway-api`, `admin`, `sso`, `auth-api-internal`, `sso-api-internal`).
5. Publishes the real APISIX manifest through `gateway-api` (including `external.iam.localhost`, `internal.iam.localhost`, and WeCom mobile HTTPS SNI).
6. Probes 10 routes on both origins plus the WeCom HTTPS callback until every route returns its expected HTTP status.

Ready signal: stdout prints `=== VERIFY-IAM LAUNCH SUMMARY ===` followed by JSON containing `project`, `contextPath`, `origin`, `internalOrigin`, `credentials`, `references`, and `cleanupCommand`. Set `CTX=<contextPath>` for all subsequent commands.

If you changed code in `apps/` or `packages/` and did not rebuild `iam-e2e-*:local`, omit `--skip-build` (or run `build-images` first); otherwise you will test stale images.

Always run `cleanup` when finished, and after any failed launch or drive iteration.

## Doctor

Run this read-only check before driving a feature and whenever anything looks off:

```bash
.agents/skills/verify-iam/scripts/verify-iam.ts doctor --context "$CTX"
```

`doctor` verifies without mutating state:
- Ownership: `runtime-context.json` and `run.json` match the exact `iam-e2e-<uuid>` project.
- Containers: all 15 Compose services are `running` (and `healthy` where healthchecks exist).
- Routes: `/portal/login` (`200`), `/iam-admin/` (`200`), `/api/iam/auth/capabilities` (`200`), `/api/iam/rpc/admin.user.search` (`403`), `/oidc/.well-known/openid-configuration` (`200`), `/sso/.well-known/authentication-configuration` (`200`) on both `origin` and `internalOrigin`, plus WeCom HTTPS callback (`400`) and `e2e-stubs` (`200`).
- Browser runtime: checks Playwright Chromium's `ldd` dependencies so missing host OS libraries (`libnspr4`, `libnss3`, `libasound2t64`) fail fast with `pnpm e2e:install`.
- Build revision: compares `verify-meta.json` against current `git HEAD` and warns if `--skip-build` was used or `HEAD` moved since launch.

Exit code `0` and `"ok": true` means the instance is safe to drive. Do not drive an instance that fails `doctor`.

## Drive

Use the project's existing Playwright + Chromium + APISIX loopback harness via `verify-iam.ts`. Do **not** rely on OS DNS for `external.iam.localhost` / `internal.iam.localhost` (they are not in `/etc/hosts`): `verify-iam.ts browser` configures Chromium `--host-resolver-rules` and the WeCom SPKI pin automatically, and `verify-iam.ts http` connects to `127.0.0.1` with the exact `Host` header.

1. **Declarative browser drive (preferred for UI + Cookie + HTTP + screenshot/ARIA proof):**
   ```bash
   .agents/skills/verify-iam/scripts/verify-iam.ts browser \
     --context "$CTX" \
     --evidence-dir test-results/verify-iam/<run-id>/<feature> \
     --steps /path/to/steps.json
   ```
   Steps can also be piped on stdin (omit `--steps`). Supported actions use stable ARIA/label/placeholder handles (never pixel coordinates): `goto`, `click` (with optional `waitForResponse`), `fill`, `press`, `wait-url`, `expect-visible`, `sms-code`, `cookies`, `request`, `poll-request`, `aria-snapshot`, `screenshot`. String values automatically interpolate `${origin}`, `${internalOrigin}`, `${adminUsername}`, `${adminPassword}`, `${smsBindingUsername}`, `${smsBindingMobile}`, `${accountBindingMobile}`, `${organizationCode}`, `${customSsoClientCode}`, `${oidcClientCode}`, `${internalApiKey}`, and any `saveAs` variable.

2. **Direct HTTP / protocol / Internal API probe through APISIX:**
   ```bash
   .agents/skills/verify-iam/scripts/verify-iam.ts http \
     --context "$CTX" \
     POST /api/iam/internal/organizations/search-dsl \
     --header "apikey: $INTERNAL_API_KEY" \
     --data '{"filter":{"field":"code","op":"eq","value":"'"$ORG_CODE"'"}}' \
     --save test-results/verify-iam/<run-id>/<feature>/internal-search.json
   ```
   Pass `--entry internal` to hit `internalOrigin`.

3. **SMS verification code readback (production SMS gateway boundary stub):**
   ```bash
   .agents/skills/verify-iam/scripts/verify-iam.ts sms \
     --context "$CTX" --phone 13800005558 --purpose "短信登录"
   ```

4. **Reset between recipes (~2-3s, no container restart):**
   ```bash
   .agents/skills/verify-iam/scripts/verify-iam.ts reset --context "$CTX"
   ```

5. **Run an existing Playwright container spec against the already-running stack:**
   ```bash
   .agents/skills/verify-iam/scripts/verify-iam.ts spec \
     --context "$CTX" \
     --spec specs/container/sms-authentication.spec.ts \
     --evidence-dir test-results/verify-iam/<run-id>/sms-spec
   ```

6. **Inspect redacted backend JSON logs:**
   ```bash
   .agents/skills/verify-iam/scripts/verify-iam.ts logs \
     --context "$CTX" --service auth-api --tail 100 \
     --save test-results/verify-iam/<run-id>/<feature>/auth-api.log
   ```

## Evidence

Store all proof artifacts under `test-results/verify-iam/<run-id>/<feature>/` (gitignored via `test-results/`, outside `test-results/e2e/<project>/`, and preserved across cleanup).

Proof standards:
- **Real user path only:** Drive login, forms, redirects, and APIs through APISIX (`/portal/*`, `/iam-admin/*`, `/sso/*`, `/oidc/*`, `/api/iam/*`). Do not call internal DB seeders or private setters to fabricate end states.
- **Action + resulting state:** Capture the browser step transcript (`transcript.json`), ARIA snapshot (`.aria.txt`), and full-page screenshot (`.png`) showing the app identity and resulting state — not just a toast or HTTP 200.
- **Verify side effects via a second view:**
  - Login/session changes: verify both the `global_session` HttpOnly cookie and `/api/iam/sso/user-info` readback.
  - Admin directory writes: verify both Admin UI/detail and asynchronous Worker publication via `/api/iam/internal/*/search-dsl` or `/oidc/me`.
  - Revocation/password recovery: verify the previously valid session now returns HTTP `401`.
- **Boundary mocks only:** `e2e-stubs` replaces only external production boundaries (SMS provider, WeCom `qyapi.weixin.qq.com`, and RP callback landing pages). All IAM services, APISIX, PostgreSQL, Redis, and Worker are real production images.

## Cleanup

Always tear down the exact Compose project created by `launch`:

```bash
.agents/skills/verify-iam/scripts/verify-iam.ts cleanup --context "$CTX"
# Or by exact project name if context file is unavailable:
.agents/skills/verify-iam/scripts/verify-iam.ts cleanup --project iam-e2e-<uuid>
```

Cleanup rules:
- **Never** kill containers or processes by generic name (`docker kill`, `pkill`, etc.) and **never** touch `shgas-iam-*` or `iam-test-infra`.
- Run `cleanup` after failed attempts too so containers, networks, and volumes do not leak.
- Cleanup removes containers, volumes, and per-project image tags while **keeping** `iam-e2e-*:local` and all proof artifacts under `test-results/verify-iam/`. Confirm evidence files still exist after cleanup.

## Helpers

Both helpers are executable and live in `.agents/skills/verify-iam/scripts/`:

- `.agents/skills/verify-iam/scripts/verify-iam.ts` (`#!/usr/bin/env bun`): lifecycle and driving CLI (`build-images`, `launch`, `doctor`, `reset`, `sms`, `http`, `browser`, `spec`, `logs`, `cleanup`). Run with `--help` for full flag usage.
- `.agents/skills/verify-iam/scripts/browser-driver.mjs` (`#!/usr/bin/env node`): Playwright Chromium step runner invoked automatically by `verify-iam.ts browser`. Do not invoke directly unless debugging Playwright arguments; pass `--context`, `--evidence-dir`, `--steps`, and `--entry`.
