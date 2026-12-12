# IAM (Identity and Access Management) Monorepo

IAM 提供统一登录、应用接入、组织与任职管理、角色授权和应用委托。管理后台维护用户与应用，SSO 门户处理登录，接入应用可使用 OIDC 或 Custom SSO。目录查询支持用户和组织搜索。

## 仓库结构

- `apps/iam-backend` 包含 Auth、SSO、Integration、Admin、Worker 和 Ops 六个独立运行入口。
- `apps/gateway` 提供 APISIX 配置校验与发布 API。
- `apps/admin` 和 `apps/sso` 分别是管理后台与 SSO 门户。
- `packages/contracts-core`、`packages/contracts-auth`、`packages/contracts-directory` 提供浏览器可用的共享契约。
- `packages/test-support` 提供测试夹具，`e2e/system` 运行整套系统的端到端测试。

七个生产工作区由四份应用 Dockerfile 交付。运行时拓扑、请求入口与恢复边界见[系统架构](docs/engineering/system-architecture.md)。

## 快速开始

从仓库根目录执行。使用 Node.js 24、Bun 1.4.5、根 [package.json](package.json) 指定版本的 pnpm，以及 Docker Compose。

### 1. 安装依赖并启动 PostgreSQL 和 Redis

```bash
pnpm install
cp docker/.env.dev.example docker/.env
docker compose --env-file docker/.env -f docker/compose.dev.yaml up --wait db redis
```

Compose 会解析整份开发配置，即使只启动 `db redis`，也需要模板中提供的 `IAM_GATEWAY_DATABASE_URL`。
这一步可以保留模板中的 Gateway 占位连接串。实际启动 Gateway 前，请按[网关配置手册](docs/releases/apisix-gateway-release.md#服务与首次配置)准备独立的数据库只读账号和 APISIX Admin 凭据。

### 2. 配置应用和迁移工具

```bash
cp apps/iam-backend/env/db/.env.example apps/iam-backend/env/db/.env
cp apps/iam-backend/env/auth/.env.example apps/iam-backend/env/auth/.env
cp apps/iam-backend/env/sso/.env.example apps/iam-backend/env/sso/.env
cp apps/iam-backend/env/integration/.env.example apps/iam-backend/env/integration/.env
cp apps/iam-backend/env/admin/.env.example apps/iam-backend/env/admin/.env
cp apps/iam-backend/env/worker/.env.example apps/iam-backend/env/worker/.env
cp apps/admin/.env.example apps/admin/.env.local
cp apps/sso/.env.example apps/sso/.env.local
```

开发 Compose 默认将 PostgreSQL 和 Redis 发布到宿主机的 `5432` 和 `6390`。把 Auth API、SSO API、Integration API、Admin API 和 Worker 示例中的 Redis URL
统一改成 `redis://localhost:6390/0`。如果调整了 Compose 端口或数据库配置，同步修改应用 URL 和迁移工具的 `DATABASE_URL`。
Auth API 的 SM2 私钥与 SSO 前端的公钥需要配对。Auth API 与 SSO API 的 `SSO_ORIGIN` 须匹配各自承载的访问入口，见[登录与会话手册](docs/releases/authentication-and-session.md)。

### 3. 执行数据库迁移

```bash
pnpm --filter @iam/backend db:migrate
```

### 4. 启动应用

在各自的终端执行对应命令。

```bash
pnpm --filter @iam/backend dev:auth
pnpm --filter @iam/backend dev:sso
pnpm --filter @iam/backend dev:integration
pnpm --filter @iam/backend dev:admin
pnpm --filter @iam/backend dev:worker
pnpm --filter @iam/admin dev
pnpm --filter @iam/sso dev
```

- Auth API：<http://localhost:30000>
- SSO API：<http://localhost:30002>
- Integration API：<http://localhost:30005>
- 管理端 API：<http://localhost:30001>
- Gateway（单独启动）：<http://localhost:30004>
- 管理后台：<http://localhost:8001/iam-admin/>
- SSO 门户：<http://localhost:8000/portal/>

Auth、SSO API 与 Integration API 在源码开发中默认启用 Scalar 和 OpenAPI JSON。Admin API 使用 tRPC。路径见[接入通用约定](docs/guides/shared-conventions.md)。
开发 Compose 默认以生产模式运行这些服务。本地调试时可在 `docker/.env` 中把对应的
`IAM_AUTH_API_NODE_ENV`、`IAM_SSO_API_NODE_ENV`、`IAM_INTEGRATION_API_NODE_ENV` 或 `IAM_ADMIN_API_NODE_ENV` 设为 `development`。

后台进程、网关与维护命令见 [Worker](apps/iam-backend/src/surfaces/worker/README.md)、[Gateway](apps/gateway/README.md)和 [Ops](apps/iam-backend/src/surfaces/ops/README.md)。

## 开发与项目文档

- [测试与验证](docs/engineering/testing.md)说明验证分层、资源隔离与 GitHub Actions `ci-gate`。脚本清单见 [package.json](package.json)。
- [文档索引](docs/index.md)登记工程规范、功能规则、接入指南、运维手册和 ADR；[AGENTS.md](AGENTS.md)按任务指向适用规则。
- [功能与业务规则](docs/index.md#功能说明)和 [GLOSSARY.md](GLOSSARY.md)维护业务不变量与领域术语。
- [使用与接入指南](docs/index.md#使用与接入指南)面向管理员和接入应用，[发布与维护](docs/index.md#发布与维护)覆盖部署、维护和恢复。

## 贡献指南

提交前可运行 `pnpm check` 或 `pnpm verify`（工具分工与 pre-commit Hook 见[测试与验证](docs/engineering/testing.md#命令与-ci-关键约定)）。涉及文档时按[文档索引的维护方式](docs/index.md#维护方式)更新对应出处并运行 `pnpm check:docs`。提交信息使用 Conventional Commits。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
