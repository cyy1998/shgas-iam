# Two-step password recovery

Two-step password recovery lets a user with a bound mobile look up their account at `/portal/reset-password`, confirm the server-masked phone number, receive a 6-digit recovery SMS code, set a new password, revoke all existing browser sessions, and sign back in with the new password.

## Sub-features

- `recovery-lookup` accepts a username on `/portal/reset-password`, advances via `下一步`, and displays a read-only masked mobile (`138****5558`).
- `recovery-sms-reset` sends a `password_reset` SMS via `/api/iam/auth/sms/send`, submits code + new password to `/api/iam/auth/recovery/password-reset`, and displays the `密码重置完成` dialog.
- `recovery-session-revocation` revokes any previously active browser session so `/api/iam/sso/user-info` immediately returns HTTP `401`.
- `recovery-relogin` confirms the user can sign in with the newly set password and obtain a fresh `200` `/api/iam/sso/user-info` response.

## How to get to it (user POV)

- Open `/portal/reset-password` directly (or click the password recovery link on `/portal/login`).
- Enter `用户名`, click `下一步`, click `获取验证码`, enter the 6-digit code and new password twice, and click `确定`.

## Driving it with verify-iam

Preconditions:

- Isolated IAM stack is running and `.agents/skills/verify-iam/scripts/verify-iam.ts doctor --context "$CTX"` returns `"ok": true`.
- Baseline state was freshly launched or restored via `.agents/skills/verify-iam/scripts/verify-iam.ts reset --context "$CTX"`.
- Seeded user `e2e-wecom-sms` has bound mobile `13800005558` and initial password `${adminPassword}`.

- **Drive the two-step recovery UI flow.** Run `.agents/skills/verify-iam/scripts/verify-iam.ts browser --context "$CTX" --evidence-dir test-results/verify-iam/proof/password-recovery` with steps:
  ```json
  [
    { "action": "goto", "url": "/portal/reset-password" },
    { "action": "fill", "label": "用户名", "value": "${smsBindingUsername}" },
    { "action": "click", "role": "button", "name": "下一步" },
    { "action": "expect-visible", "role": "button", "name": "获取验证码" },
    { "action": "aria-snapshot", "file": "01-step2-masked-mobile.aria.txt" },
    { "action": "screenshot", "file": "01-step2-masked-mobile.png" },
    {
      "action": "click",
      "role": "button",
      "name": "获取验证码",
      "waitForResponse": { "urlIncludes": "/api/iam/auth/sms/send", "status": 200, "saveFile": "02-sms-send.json" }
    },
    { "action": "sms-code", "phone": "${smsBindingMobile}", "purpose": "找回密码", "saveAs": "resetCode" },
    { "action": "fill", "placeholder": "请输入验证码", "value": "${resetCode}" },
    { "action": "fill", "placeholder": "请输入新密码", "exact": true, "value": "VerifyRecovered42Pwd" },
    { "action": "fill", "placeholder": "请再次输入新密码", "value": "VerifyRecovered42Pwd" },
    {
      "action": "click",
      "role": "button",
      "name": "确\\s*定",
      "nameRegex": true,
      "waitForResponse": { "urlIncludes": "/api/iam/auth/recovery/password-reset", "status": 200, "saveFile": "03-password-reset.json" }
    },
    { "action": "expect-visible", "role": "dialog", "name": "密码重置完成" },
    { "action": "aria-snapshot", "file": "04-reset-complete.aria.txt" },
    { "action": "screenshot", "file": "04-reset-complete.png" }
  ]
  ```
  `/api/iam/auth/recovery/password-reset` returns HTTP `200` with `data.passwordReset: true`, `data.sessionRevocation: "complete"`, `data.revocationAudit: "recorded"`, and the `密码重置完成` dialog becomes visible.
- **Verify cross-context session revocation and new-password sign-in.** Run:
  ```bash
  .agents/skills/verify-iam/scripts/verify-iam.ts spec \
    --context "$CTX" \
    --spec specs/container/password-recovery.spec.ts \
    --evidence-dir test-results/verify-iam/proof/password-recovery-spec
  ```
  Playwright signs in on Browser Context A, completes recovery on Context B, confirms Context A's `/api/iam/sso/user-info` immediately returns `401`, and signs in on Context B with the new password.

## Gotchas

- Only accounts with a bound mobile can complete recovery; `${adminUsername}` has no bound mobile at baseline, so use `e2e-wecom-sms` (`13800005558`) unless you first bind a mobile to another user.
- The SMS stub purpose string for recovery is literally `找回密码` (distinct from `短信登录` and `绑定或更换手机号`).
- Because password recovery mutates the seeded user's password hash and revokes sessions, always run `.agents/skills/verify-iam/scripts/verify-iam.ts reset --context "$CTX"` afterward before running another feature recipe.
