# 测试与验证

## 验证节奏

按失败会出现的边界选测试。纯计算看输入和结果，数据库锁与回滚需要真实并发事务，跨进程重试需要观察对外效果。仅浏览器、网关和服务共同参与的行为才需要整条链路。

## 收集与编排

[集成调度器](../../scripts/run-test-integration.ts)管理测试资源。排查失败时先区分资源启动、用例执行和清理阶段。共享宿主机上，强制清理可能中断其他工作树的运行。

### 架构守卫

[依赖与测试规则](../../scripts/architecture-guard.ts)和[入口可达性](../../scripts/entrypoint-audit.ts)检查静态关系。涉及跨事务恢复、有效时间或权限变化时，仍须观察失败后的业务状态。

## 命令与 CI 关键约定

[本地命令](../../package.json)与[远端门禁](../../.github/workflows/ci.yml)覆盖的环境不同。托管环境验收复用已有资产，销毁前先确认资源归属。独立验收入口为 `pnpm verify:iam --help`。

## OIDC 互操作验收

先运行 `pnpm test:infra:up` 准备测试用 PostgreSQL 和 Redis。以下命令在仓库根目录执行。外部程序和容器验收需单独运行。

- `pnpm test:integration --file apps/iam-backend/test-integration/sso/oidc/oidc-rp.integration.test.ts` 用原版 `openid-client@6.9.1` 验证发现、授权、刷新、密钥轮换、撤销和退出。回环 RP 用在线 JWKS 验证 Logout Token。
- `OAUTH2_PROXY_BIN=/path/to/oauth2-proxy pnpm test:oidc:oauth2-proxy` 启动 `oauth2-proxy@v7.15.6`。检查 PKCE、限流恢复、旧密钥在重叠期内的自动刷新，以及撤销后的首个请求。Linux amd64 可运行 `pnpm test:oidc:oauth2-proxy --download` 下载并校验归档。
- `pnpm test:oidc:conformance` 通过 Docker Compose 启动 OpenID Foundation Conformance Suite。需安装 OpenSSL，并留出本机端口 8443 和 8444。依次运行 Config、Basic、RP-Initiated Logout、Back-Channel RP-Initiated Logout 四个计划。遇到 `FAILED` 或 `INTERRUPTED` 会失败退出。按控制台路径查看 `test-results/oidc-conformance/<runId>/report.json` 和各计划的 ZIP，分别核对警告、跳过和待人工复核项。本地运行不代表获得官方认证。
- 运行 `pnpm e2e:install` 安装 Chromium，再运行 `pnpm test:e2e` 构建镜像并执行容器测试。[浏览器 SDK 用例](../../e2e/system/specs/container/oidc-sdk-browser.spec.ts)使用真实的 `oidc-client-ts` 验证跨域 PKCE、刷新、撤销及两种退出流程。[机密客户端用例](../../e2e/system/specs/container/oidc-t6-t12.spec.ts)通过管理界面轮换密钥，并验证 Worker 对两次独立会话的退出投递。

验收报告可能包含临时凭据和令牌。仅在受控环境查看，分享前先脱敏。
