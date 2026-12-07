# SSO Portal login

SSO Portal login lets a user authenticate with username/password or a 6-digit SMS code through APISIX, optionally skip or complete the post-login mobile binding prompt, establish an HttpOnly `global_session` root cookie, and resume the originating application callback.

## Sub-features

- `portal-login-password` authenticates with username and password and establishes an IAM root session.
- `portal-login-sms` switches to the `手机登录` tab, sends a real SMS code via `/api/iam/auth/sms/send`, and signs in via `/api/iam/auth/login/mobile`.
- `portal-phone-prompt` prompts users without a bound mobile after password login to either bind a verified mobile or click `跳过`.
- `portal-session-readback` confirms the authenticated user identity through `/api/iam/sso/user-info` with `Client: iam`.

## How to get to it (user POV)

- Navigate to `/sso/authorize?client=<clientCode>&redirectUrl=<callbackUrl>` (which redirects unauthenticated browsers to `/portal/login`).
- Open `/portal/login` directly in the browser on either `external.iam.localhost` or `internal.iam.localhost`.
- Open `/iam-admin/` while unauthenticated (redirects to `/portal/login` with an Admin SSO continuation).

## Driving it with verify-iam

Preconditions:

- Isolated IAM stack is running and `.agents/skills/verify-iam/scripts/verify-iam.ts doctor --context "$CTX"` returns `"ok": true`.
- Baseline state was freshly launched or restored via `.agents/skills/verify-iam/scripts/verify-iam.ts reset --context "$CTX"`.
- Seeded SMS user `e2e-wecom-sms` has bound mobile `13800005558`; `${adminUsername}` has no bound mobile initially.

- **Drive SMS login end to end.** Run `.agents/skills/verify-iam/scripts/verify-iam.ts browser --context "$CTX" --evidence-dir test-results/verify-iam/proof/sso-portal-login` with the following steps JSON on stdin:
  ```json
  [
    {
      "action": "goto",
      "url": "/sso/authorize?client=${customSsoClientCode}-dual&redirectUrl=${origin}/e2e/custom-sso/callback"
    },
    { "action": "wait-url", "pathname": "/portal/login" },
    { "action": "expect-visible", "role": "tab", "name": "手机登录" },
    { "action": "aria-snapshot", "file": "01-login-page.aria.txt" },
    { "action": "screenshot", "file": "01-login-page.png" },
    { "action": "click", "role": "tab", "name": "手机登录" },
    { "action": "fill", "label": "手机号", "value": "${smsBindingMobile}" },
    {
      "action": "click",
      "role": "button",
      "name": "获取验证码",
      "waitForResponse": { "urlIncludes": "/api/iam/auth/sms/send", "status": 200, "saveFile": "02-sms-send.json" }
    },
    { "action": "sms-code", "phone": "${smsBindingMobile}", "purpose": "短信登录", "saveAs": "smsCode" },
    { "action": "fill", "placeholder": "验证码", "exact": true, "value": "${smsCode}" },
    {
      "action": "click",
      "role": "button",
      "name": "安全登录",
      "waitForResponse": { "urlIncludes": "/api/iam/auth/login/mobile", "status": 200, "saveFile": "03-login-mobile.json" }
    },
    { "action": "wait-url", "urlEquals": "${origin}/e2e/custom-sso/callback" },
    { "action": "cookies", "expectCookie": { "name": "global_session", "httpOnly": true }, "saveFile": "04-cookies.json" },
    {
      "action": "request",
      "method": "GET",
      "url": "/api/iam/sso/user-info",
      "headers": { "Client": "iam" },
      "expectStatus": 200,
      "expectPath": "data.profile.username",
      "expectEquals": "${smsBindingUsername}",
      "saveFile": "05-user-info.json"
    },
    { "action": "aria-snapshot", "file": "06-callback.aria.txt" },
    { "action": "screenshot", "file": "06-callback.png" }
  ]
  ```
  The browser redirects from `/sso/authorize` to `/portal/login`, sends and consumes a real 6-digit SMS code, sets an HttpOnly `global_session` cookie on `external.iam.localhost`, returns `e2e-wecom-sms` from `/api/iam/sso/user-info`, and lands on `${origin}/e2e/custom-sso/callback`.
- **Drive password login with phone-binding prompt.** Reset state with `.agents/skills/verify-iam/scripts/verify-iam.ts reset --context "$CTX"`, then drive `/iam-admin/` with `fill` (`label: "工号 / 账号"`, value `${adminUsername}`), `fill` (`placeholder: "请输入登录密码"`, value `${adminPassword}`), `click` (`role: "button"`, `name: "安全登录"`), and `click` (`role: "button"`, `name: "跳过"`, `exact: true`), followed by `wait-url` on `/iam-admin/users` and `request` `GET /api/iam/sso/user-info` with `Client: iam-admin`. The browser lands on the Admin Console and `/api/iam/sso/user-info` returns `data.profile.username === ${adminUsername}`.
- **Full automated companion spec (including post-login phone binding).** Run `.agents/skills/verify-iam/scripts/verify-iam.ts spec --context "$CTX" --spec specs/container/sms-authentication.spec.ts --evidence-dir test-results/verify-iam/proof/sms-spec`. Both tests pass without relaunching Docker.

## Gotchas

- `e2e-stubs` only accepts two fixture mobile numbers (`13800005558` for SMS login/recovery and `13800005559` for post-login binding). Any other phone number is rejected with HTTP `400` by the SMS stub.
- Seeded `${adminUsername}` and `${delegateeUsername}` have no mobile bound initially; password login stops on the post-login phone prompt until you either bind `13800005559` or click `跳过`.
- Cookies are isolated per entry hostname (`external.iam.localhost` vs `internal.iam.localhost`). Logging in on `origin` does not authenticate requests sent to `internalOrigin`.
- Never trust a `200` from `/api/iam/auth/login/*` alone; always verify the `global_session` cookie and a second readback via `/api/iam/sso/user-info`.
