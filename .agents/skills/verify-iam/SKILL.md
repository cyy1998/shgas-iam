---
name: verify-iam
description: 仅在用户显式调用 $verify-iam 时，用隔离的 IAM 容器和真实浏览器验收登录、会话或目录变更。
---

# IAM 端到端验收

从仓库根目录运行，先确认 Docker 和 Playwright Chromium 可用。只操作本次 `launch` 创建的 `iam-e2e-<uuid>`，不要操作 `shgas-iam-*` 或 `iam-test-infra`。
改动代码后重新 `launch`，默认会构建镜像。只有用当前代码执行过 `pnpm verify:iam build-images` 才能用 `--skip-build`。

## 短信登录

以下示例检查回调地址、HttpOnly 会话 Cookie 和同一会话下的用户身份。退出时清理本次环境，证据留在 `test-results`。

```bash
(
  set -eu
  umask 077
  mkdir -p test-results
  RUN=$(mktemp -d "$PWD/test-results/verify-iam.XXXXXXXX")
  pnpm verify:iam launch --summary "$RUN/launch.json" >/dev/null
  CTX=$(bun -e 'console.log((await Bun.file(process.argv[1]).json()).contextPath)' "$RUN/launch.json")
  trap 'pnpm verify:iam cleanup --context "$CTX"' EXIT
  pnpm verify:iam doctor --context "$CTX"
  cat >"$RUN/steps.json" <<'JSON'
[
  {"action":"goto","url":"/sso/authorize?client=${customSsoClientCode}-dual&redirectUrl=${origin}/e2e/custom-sso/callback"},
  {"action":"expect-visible","role":"tab","name":"手机登录"},
  {"action":"click","role":"tab","name":"手机登录"},
  {"action":"fill","label":"手机号","value":"${smsBindingMobile}"},
  {"action":"click","role":"button","name":"获取验证码","waitForResponse":{"urlIncludes":"/api/iam/auth/sms/send","status":200}},
  {"action":"sms-code","phone":"${smsBindingMobile}","purpose":"短信登录"},
  {"action":"fill","placeholder":"验证码","exact":true,"value":"${smsCode}"},
  {"action":"click","role":"button","name":"安全登录","waitForResponse":{"urlIncludes":"/api/iam/auth/login/mobile","status":200}},
  {"action":"wait-url","urlEquals":"${origin}/e2e/custom-sso/callback"},
  {"action":"cookies","expectCookie":{"name":"global_session","httpOnly":true},"saveFile":"cookies.json"},
  {"action":"request","url":"/api/iam/sso/user-info","headers":{"Client":"iam"},"expectStatus":200,"expectPath":"data.profile.username","expectEquals":"${smsBindingUsername}"}
]
JSON
  pnpm verify:iam browser --context "$CTX" --evidence-dir "$RUN" --steps "$RUN/steps.json"
)
```

## 改验其他场景

- 优先复用[容器用例](../../../e2e/system/specs/container)，在清理前运行 `pnpm verify:iam spec --context "$CTX" --spec specs/container/<文件名>.spec.ts`。独立场景之间用 `pnpm verify:iam reset --context "$CTX"` 恢复种子数据。
- 自定义步骤按数组顺序执行。保留 `<<'JSON'` 的引号，让[浏览器驱动](../../../e2e/system/src/verify-iam/browser-driver.mjs)替换变量。`${origin}` 始终是外网入口，`--entry internal` 将相对路径和 `${baseOrigin}` 切到内网。
- 撤销会话后用原会话请求用户信息，确认返回 401。目录写入后先在管理端回读，再用 `poll-request` 轮询内部 API，按 `expectPath` 和 `expectEquals` 核对发布结果。
- 报告实际断言和 `transcript.json` 路径，失败时查看 `transcript-failed.json`。不要贴出启动摘要、密钥、验证码或 Cookie 值。
