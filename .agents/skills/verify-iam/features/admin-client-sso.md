# Admin client & Custom SSO

Admin client & Custom SSO lets an administrator sign into `/iam-admin/`, toggle an application between `正常` and `维护中`, configure and enable/disable Custom SSO protocol settings, issue and exchange Custom SSO authorization codes, query `user-info` and gateway `authz`, and revoke active client sessions.

## Sub-features

- `client-maintenance-toggle` switches a client between `正常` and `维护中` and blocks `/sso/authorize` and `/api/iam/sso/user-info` with HTTP `503` (`AUTH.MAINTENANCE`) without clearing cookies.
- `client-custom-sso-config` configures `Custom SSO` protocol, callback endpoints, redirect URIs, and subject claims, then enables or disables SSO.
- `custom-sso-authorize-exchange` redirects through `/sso/authorize` to the registered callback with `code`, exchanges it at `/sso/token` using HTTP Basic credentials for a `sid`, and reads subject claims from `/api/iam/sso/user-info` and `/api/iam/sso/authz`.
- `client-session-revoke` revokes a client session via Admin session management and verifies subsequent `/api/iam/sso/user-info` calls return HTTP `401`.

## How to get to it (user POV)

- Open `/iam-admin/`, sign in as an administrator, open `应用管理` (`/iam-admin/clients`), and edit a client at `/iam-admin/clients/<clientCode>/edit?section=basic` or `?section=sso`.
- Initiate a Custom SSO login from a relying application by opening `/sso/authorize?client=<clientCode>&redirectUrl=<redirectUrl>&state=<state>`.
- Exchange the callback `code` at `POST /sso/token` and read session info at `GET /api/iam/sso/user-info` or `GET /api/iam/sso/authz`.

## Driving it with verify-iam

Preconditions:

- Isolated IAM stack is running and `.agents/skills/verify-iam/scripts/verify-iam.ts doctor --context "$CTX"` returns `"ok": true`.
- Baseline state was freshly launched or restored via `.agents/skills/verify-iam/scripts/verify-iam.ts reset --context "$CTX"`.
- Seeded client `${customSsoClientCode}` starts with `ssoEnabled: false`, while `${customSsoClientCode}-dual` is preconfigured with Custom SSO enabled on both origins.

- **Sign into Admin and toggle Maintenance in the UI.** Run `.agents/skills/verify-iam/scripts/verify-iam.ts browser --context "$CTX" --evidence-dir test-results/verify-iam/proof/admin-client-sso` with steps:
  ```json
  [
    { "action": "goto", "url": "/iam-admin/" },
    { "action": "fill", "label": "工号 / 账号", "value": "${adminUsername}" },
    { "action": "fill", "placeholder": "请输入登录密码", "value": "${adminPassword}" },
    { "action": "click", "role": "button", "name": "安全登录" },
    { "action": "click", "role": "button", "name": "跳过", "exact": true },
    { "action": "wait-url", "urlIncludes": "/iam-admin/" },
    { "action": "goto", "url": "/iam-admin/clients/${customSsoClientCode}/edit?section=basic" },
    { "action": "click", "label": "全局状态" },
    { "action": "click", "withinSelector": ".ant-select-dropdown:visible", "text": "维护中", "exact": true },
    {
      "action": "click",
      "role": "button",
      "name": "更新全局状态",
      "waitForResponse": { "urlIncludes": "admin.client.updateStatus", "status": 200, "saveFile": "01-maintenance-rpc.json" }
    },
    { "action": "aria-snapshot", "file": "02-client-maintenance.aria.txt" },
    { "action": "screenshot", "file": "02-client-maintenance.png" }
  ]
  ```
  `admin.client.updateStatus` returns HTTP `200` with `changed: true`, and the client edit page displays `维护中`.
- **Confirm Maintenance boundary via APISIX HTTP.** Run `.agents/skills/verify-iam/scripts/verify-iam.ts http --context "$CTX" GET "/sso/authorize?client=${customSsoClientCode}-dual&redirectUrl=${origin}/e2e/custom-sso/callback"` (when that client is in Maintenance) or run the full Custom SSO lifecycle spec:
  ```bash
  .agents/skills/verify-iam/scripts/verify-iam.ts spec \
    --context "$CTX" \
    --spec specs/container/admin-custom-sso.spec.ts \
    --evidence-dir test-results/verify-iam/proof/admin-custom-sso-spec
  ```
  Playwright exercises UI protocol configuration (`保存协议及配置`, `启用 SSO`, `停用 SSO`), `/sso/authorize` → `/sso/token` exchange, `/api/iam/sso/user-info` + `/api/iam/sso/authz` (`X-User-Info` header), Maintenance `503` recovery, session revocation (`401`), and delegation resolution through APISIX.

## Gotchas

- `Client Snapshot` caches client protocol configuration and credentials in Redis with a short TTL, and Admin writes best-effort invalidate it; after updating client status or SSO config, verify the live effect on `/sso/authorize` or `/api/iam/sso/user-info` rather than assuming the UI save alone proved gateway propagation.
- Ant Design `<Select>` dropdowns render in a portal outside the form DOM; select options using `withinSelector: ".ant-select-dropdown:visible"` instead of scoping inside the form.
- Admin tRPC requests require the `Client: iam-admin` header and an authenticated Admin browser session cookie; anonymous calls to `/api/iam/rpc/*` return `403`.
- Custom SSO callback endpoints must match the client's registered `callbackEndpoints`; unregistered callbacks fail at `/sso/authorize`.
