# 测试与验证

本页维护验证分层、验证节奏、质量与 Bun 异步约束、资源隔离、核心命令坑点与 CI 门禁。分层与 CI 决策见 [ADR-0060](../adr/0060-unify-test-architecture-sandbox-and-ci-gate.md)。

## 验证节奏

- **分级门禁**：合入 `main` 的唯一权威门禁是远端 GitHub Actions `ci-gate`。
  - 仅属 `docs-only` 范围的改动：本地跑 `pnpm check:docs` 与 `git diff --check`（或 `pnpm check`）；交接 AFK 的设计文档提交同此标准。
  - 常规代码/配置改动：实施中跑受影响 workspace 的 Unit、typecheck、适用文档检查与定向 `pnpm test:integration`（`--workspace <pkg>` / `--file <path>`）；手动交付前完成 `pnpm check`、`pnpm test:unit` 与受影响范围 `pnpm test:integration`（或 `pnpm verify`），跨服务旅程、Dockerfile 或网关改动按需补跑 `pnpm test:e2e`。
  - **AFK 沙箱验证边界**：实施阶段仅运行受影响范围的聚焦验证与 `git diff --check`，**禁止**运行全仓 `pnpm verify`、全量 Integration 或 `pnpm test:e2e`；集中 `repair-and-verify` 在干净候选上运行 `pnpm check`、相关定向 Unit/Integration 与 `git diff --check`（无特权沙箱内不含 `docker.sock`，不跑 E2E）。
- **同宿主串行**：共享宿主机本地 `iam-test-infra` 端点的交互会话与 worktree 须串行执行 `pnpm verify`、全量 `pnpm test:integration` 与 `pnpm test:e2e`，待上一轮退出并清理资源后再启下一轮（`shgas-afk` 在无特权单容器内独立启动测试栈，不占宿主机测试端口，由其全局并发槽位 `maxConcurrentSandboxes` 控制）。
- **证据复用与基线失败**：同一候选 SHA 在依赖、配置与环境未变时，可复用已通过结果，仅补跑缺失或失效项；后续改动须重评有效范围。最终证据记录候选 SHA、命令、范围、结果与未执行项。认定基线失败须在固定基线与可比环境复现举证并经维护者接受。

## 验证选择

| 要验证的事实                      | 选择依据                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 类型兼容、包出口、依赖方向        | 消费方 typecheck 与 `pnpm check:architecture`（[架构守卫](#架构守卫)）                                       |
| 业务规则、DTO 裁剪、前端交互      | Unit（L1）：进程内、内存 Hono、jsdom 或无网络 MSW，Turbo 编排缓存                                            |
| 事务、恢复、正式接线、POSIX 信号  | Integration（L2）：真实 PostgreSQL/Redis/APISIX/子进程，`pnpm test:integration` 调度                         |
| 跨服务旅程、真实代理 Cookie、镜像 | Full-system E2E（L3）：独占生产容器 Compose 栈（`pnpm test:e2e`）；Cookie 域隔离须经真实 hostname            |
| 目标环境恢复、放流                | 按[运维通用约定](../releases/ops-conventions.md)与[适用手册](../index.md#发布与维护)核验现场配置、数据与入口 |

## 路径与命名

- **Unit（L1）**：workspace 内 `__tests__/*.test.ts[x]`（Admin/SSO 浏览器 DOM 用例为 `*.dom.test.ts[x]`）。
- **类型契约**：typecheck 收集的 `*.type-contract.ts`（既有例外：[schema-export-contract.typecheck.ts](../../apps/iam-backend/src/platform/db/schema-export-contract.typecheck.ts)），用正向约束与 `@ts-expect-error` 验证边界。
- **Integration（L2）**：workspace 内 `test-integration/<feature>/**/*.integration.test.ts`，由 Bun 执行。
- **Full-system E2E（L3）**：`e2e/system/specs/**/*.spec.ts`，由 Playwright 执行。

## 测试质量原则

- 一例保护一个可命名行为，自建自清状态；仅替换外部依赖，保留被测模块内部协作；断言须能抓出错误实现（如给 mapper 多余字段验证裁剪）。
- **禁止纯展示测试**：不锁定纯静态文案、图标、样式、DOM 排列或 mock 回显；保留由权限、输入、状态或恢复驱动的可见变化以及协议转义/脱敏契约。E2E 旅程通过真实请求、回读、持久状态、回调 URL 或 Cookie 断言。
- 删旧测试前确认生效契约已有等效覆盖；清理退役测试时一并删除专用 fixture 与故障开关。

## Bun 异步断言

Bun 测试中对数据库、Redis、HTTP、子进程与 readiness 等真实 I/O Promise，**必须先用普通 `await` 完成（失败路径先 `try/catch` 捕获 rejection），再做同步断言**；禁用 `.resolves`、`.rejects` 与 async `toThrow`（规避自 Bun 1.3.14 起观察到的异步 matcher 重入事件循环悬挂，见[上游 #33261](https://github.com/oven-sh/bun/issues/33261)）：

```ts
const report = await gate.verify(validInput);
expect(report).toMatchObject(expectedReport);

let failure: unknown;
try {
  await gate.verify(invalidInput);
} catch (error) {
  failure = error;
}
expect(failure).toBeInstanceOf(ExpectedError);
```

## 收集与编排

七个生产工作区是 IAM Backend、Gateway、Admin、SSO 和三个浏览器契约包。测试工作区为 `@iam/test-support` 和 `@iam/e2e-system`。

- 每个测试归属一个 workspace 的一个 collection（Vitest 不跨 workspace 共享配置）。Turbo 缓存 `build`、`typecheck`、`test:unit`。L2 由根 [`scripts/run-test-integration.ts`](../../scripts/run-test-integration.ts) 收集调度。含 L2 测试的 workspace 在 `package.json` 的 `iamTest.integration` 对象直接声明所需资源（如 `{ "postgres": true, "redis": true }`、`{ "postgres": true, "apisix": true }`），无需外部资源时用 `{}`。Bun 关闭自动加载 `.env`，仅读进程环境，单用例默认超时本地 10s / CI 15s，本地默认并发上限与 CI 并发上限均为 3，首错取消在途进程树。
- **工作区分片**：`@iam/backend` 在 `iamTest.integrationShards` 声明 8 个分片。运行器优先启动耗时较长的任务，并按文件大小向分片分配完整测试文件，每个分片拥有独立的 Redis 槽位和日志。分片共享顶层并发上限。使用独占 APISIX 的工作区保持单任务运行。
- **Root 工具链一次性验证**：runner、资源管理、Git hook 与静态守卫统一采用一次性行为验证（正常/失败/退出码/独立临时资源清理），不维护常驻根单测；无特权沙箱经独立 `shgas-afk` 的 `shgas-afk smoke --repo shgas-iam` 实测。

### 架构守卫

静态规则由 [`scripts/architecture-guard.ts`](../../scripts/architecture-guard.ts) 实施，运行 `pnpm check:architecture`。永久规则须对应文档约束，且现有类型或行为检查无法更直接覆盖。用临时允许与违规 fixture 调用 `analyzeRepositoryArchitecture(repoRoot)`，验证后清理临时目录。

`entrypoint-reachability` 守卫用 `bun build --metafile` 分别打包 Auth、SSO、Integration、Admin、Worker、Ops 与 Gateway 的生产入口，检查构建输入以及保留在元数据和 JavaScript 中的外部导入。角色的隔离规则集中声明在 [`scripts/entrypoint-audit.ts`](../../scripts/entrypoint-audit.ts)。用 `bun scripts/entrypoint-audit.ts --build-dir <dir>` 可保留各角色的 bundle、元数据和 SHA-256 清单。

- 后端守卫检查 [核心模块依赖图与 Named Interface](backend-architecture.md#运行时分层与装配)、六个角色的适配器边界、动态加载字面量、显式导出和 UnitOfWork 约定。Role Assignment schema 的使用和导出另受 owner 规则约束。
- Admin 与 SSO 共用五条生产源码规则。`frontend-module-matrix` 检查目录、层间依赖、页面切片和公开应用入口。`frontend-feature-privacy` 检查 Named Interface、私有目录及通配重导出。`frontend-framework-boundary` 检查 Ant Design 与 Admin tRPC 的依赖边界。`frontend-import-cycle` 报告包含类型导入的内部依赖环。`frontend-page-naming` 要求页面私有目录使用 `components/` 和 `hooks/`。参见[前端模块边界](frontend-architecture.md#模块边界)。
- Bun 异步断言规则覆盖所有非前端 workspace 的 `src/**/__tests__/**/*.ts`、`test-integration/**/*.ts` 及全部 `e2e/system/src/**/*.ts`。使用 Vitest 的 Admin 和 SSO 不受此规则约束。
- `e2e/system/src/__tests__/` 仅允许 `managed-iam-input.test.ts` 和 `e2e-stubs-server.test.ts`。运行时接线由 Full-system E2E 验证。
- Admin 测试使用真实 Ant Design 组件，禁止 `vi.mock("antd")`。
- `apps/iam-backend/test-integration/{admin,integration}/` 中，核心目录表（`users`、`organizations`、`positions`、`employments`、`roles`、`clients`）统一通过 `@backend/platform/db/testing/seed` 写入。数据库约束失败的测试可用 `captureRejection` / `expectRejection` 直接断言 `.insert(...)` 的结果。

应用 Dockerfile 先按锁文件运行 `pnpm fetch`，再逐个复制目标应用和工作区依赖。前端镜像复制构建闭包，后端镜像复制生产闭包。两者均使用 `--filter <target>...` 离线安装。架构守卫沿 `FROM` 与 `COPY --from` 校验参与最终镜像构建的阶段。后端最终阶段接收六个角色的 bundle 和 `pnpm deploy --prod` 生成的生产依赖。Gateway 接收完整的生产部署目录。前端最终阶段接收静态资源与 Nginx 配置。实际镜像由 L3 E2E 和后端镜像的 Ops 入口冒烟测试验证。

### 专用资源与隔离

- **独占端点**：本地由 `pnpm test:infra:up` / `down` 启停 [`scripts/test-resources/compose.yaml`](../../scripts/test-resources/compose.yaml)，默认绑定 `127.0.0.1` 的 PostgreSQL `55432`、Redis `56379`、APISIX Admin `59180`（自备服务设 `IAM_TEST_POSTGRES_URL`、`IAM_TEST_REDIS_URL`，真实 Gateway 测试另配对设 `IAM_TEST_APISIX_ADMIN_URL` 与 `IAM_TEST_APISIX_ADMIN_KEY`）。**同一套端点上的顶层 Integration 命令必须串行执行**。
- **PostgreSQL 模板库守卫**：建模板前校验库名含测试标识，拒绝系统库与任何匹配 `DATABASE_URL` / `IAM_*_DATABASE_URL` 的库；按文件克隆独立库，用例间按实际数据截断重置，结束删克隆库。
- **Redis 32 槽位与清理顺序**：预检 `PING` 与 `SELECT 31`，按并发任务分配独占 `/1`–`/31`（`/0` 保留）；用例结束**先停已登记执行者再 `FLUSHDB`**，停止失败跳过重置并报错，**严禁 `FLUSHALL`**。
- **Gateway APISIX 基线与残留恢复**：命中真实 APISIX 测试前验 7 类资源空基线，收尾重置并回读。若命令被强杀或预检发现 APISIX 残留，先确认任务进程树退出，再依次执行 `pnpm test:infra:down && pnpm test:infra:up` 重建本地服务。
- 进程测试退出/超时后通过 `/proc` 归属标记或 POSIX `-pid` 回收进程树；逐任务日志位于 `test-results/integration/<run-id>/logs/<pkg>.log`。

### 共享测试夹具

- `@iam/test-support` 提供原生 PostgreSQL 克隆与空库夹具、专用 URL 校验、独占 Redis 夹具与数据库重置，以及作用域清理和按登记逆序执行的清理栈。
- `@iam/test-support` 的 `/external-test-resources` 与 `/assertions` 支持 Node 和 Bun。架构守卫禁止这些入口及其本地依赖导入或重新导出 `bun` 及 `bun:*`。Bun 的 Redis 生命周期钩子由 `/bun-redis` 提供。
- 需要 Drizzle 的集成测试从 `@backend/platform/db/testing` 获取夹具工厂或文件级生命周期钩子。测试数据优先通过 `@backend/platform/db/testing/seed` 写入，组织 Seeder 同时生成路径和闭包；`apps/iam-backend/test-integration/{admin,integration}/`对核心目录表的写入由架构守卫强制走 Seeder（数据库约束失败断言除外）。需要发布 User Document 时使用 `@backend/documents/core/testing` 的发布辅助。

## Full-system E2E

`pnpm test:e2e` 启动独占生产容器栈（`iam-e2e-<uuid>`，构建 `backend`、`gateway-api`、`admin`、`sso`、`apisix`、`e2e-stubs` 六个镜像，另拉取 PostgreSQL、Redis 与 etcd。所有后端角色复用 `backend` 镜像，`e2e-stubs` 承接企微 HTTPS、短信与 RP 回调），用 Node 启动单 Playwright worker 运行跨服务旅程。短信登录、两步找回密码、IAM 根会话绑手机和企微扫码绑定均经 APISIX `/api/iam/auth/*` 与真实浏览器 Cookie 验证，按手机号和用途从短信桩读回六位数字码。容器测试也覆盖 OIDC 和 Custom SSO、真实 `forward-auth` 对同一上游的拒绝与身份转发、Admin 停用账号后 SSO 拒绝现有会话、Worker 发布组织文档后的 Internal 搜索，以及 Admin 写委托后 Internal 经 APISIX 的解析。播种后，包含全表截断语句和纯数据导出的 SQL 快照直接生成在 PostgreSQL 容器的临时目录中。每个 spec 边界由容器内的 `psql` 在单事务中原地恢复该快照。Compose 删除容器时一并回收快照文件。Redis 从 runner 上的种子快照单独事务恢复，随后重置桩状态。测试证书与 CA 生成说明见 [`e2e/system/test-assets/README.md`](../../e2e/system/test-assets/README.md)，诊断留证位于 `test-results/e2e/<project>/`。

### 托管环境验收

对已完成初始化与网关发布的独立托管环境，使用 `pnpm test:e2e:managed`（`IAM_MANAGED_ACCEPTANCE_INPUT_FILE` 指向私有 JSON，含 `environment` [`shrq-srv-test` / `shrq-srv-prod`，须与库名匹配]、`origin`、`database`、`databaseUrl`、`admin.username/password` 与 `redis` 配置）。入口使用 Node 启动 `playwright.managed.config.ts`。该模式经真实管理入口执行受控写测并清理恢复（用户临时改名并恢复、组织创建重命名后逐级清理），验收前确认目标环境允许写入，以发布结果与清理完成为通过标准。

## 命令与 CI 关键约定

完整脚本清单以根 [`package.json`](../../package.json) 为准；6 个核心根命令为 `pnpm check`（7 步只读静态与契约检查）、`pnpm fix`、`pnpm test:unit`、`pnpm test:integration`、`pnpm test:e2e`、`pnpm verify`（本地 `check → test:unit → test:integration → build`，运行前先 `pnpm test:infra:up`）。工具分工：Biome 负责 JS/TS/JSON/CSS，Prettier 负责 Less/YAML/Markdown（YAML 仅排版不引通用 linter，语义由消费工具校验），Stylelint 检查 Less（保留现有样式语言不做迁移）。

- **`--workspace` 与 `--file` 作用域**：`pnpm test:integration` 的 `--workspace` 与 `--file` 均可重复，但 **`--file` 对整条命令全局生效**——不可在同一条命令里混跑“某 workspace 全量 + 另一 workspace 单文件”，应拆成两条命令。
- **E2E 参数顺序与清理**：`--skip-build`（复用 `pnpm --filter @iam/e2e-system runtime:build-images` 构建的六个 `iam-e2e-*:local` 镜像）与 `--keep`（保留现场并打印清理命令）**必须放在 `--` 之前**，遇到 `--` 后余下参数直传 Playwright。保留现场或异常中断后用准确 project 名清理：
  ```bash
  pnpm --filter @iam/e2e-system runtime:cleanup -- --project iam-e2e-<resource-id>
  ```
- **GitHub Actions `ci-gate`** 是 [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) 的唯一 Required Check。PR 与正常 `main` push 的纯文档变更由 [`scripts/verify-docs.ts`](../../scripts/verify-docs.ts) 识别并仅跑 `doc-check`（范围见 [docs-scope.ts](../../scripts/docs-scope.ts)，包含后端模块 README。文件模式须保持为普通文件）。代码变更 Ready PR 跑 `fast`、`integration` 和 `e2e`。`fast` 构建 `apps/iam-backend/Dockerfile`，分别用 `dist/ops/index.js --help` 和镜像默认命令验证 Ops 入口，另用 `docker compose config --quiet` 校验生产应用 Compose 和示例环境配置。代码变更 Draft PR 跳过 `e2e`，由 `ci-gate` 拒绝。Ready PR 转回 Draft（`converted_to_draft`）时重新运行 CI。
- **合入后缓存预热与全量验证**。正常 `main` 代码 push 跑 `fast` 和 `e2e-cache-warm`，由 `main-cache-warm-gate` 汇总。预热用 `pnpm --filter @iam/e2e-system runtime:build-images` 单独构建六个 Compose 镜像、打 `:local` 标签并刷新 GHA 缓存，无需启动容器或安装 Chromium。启用前须核对 `main` Active Ruleset 已要求通过 PR 合入、只要求 GitHub Actions 的 `ci-gate`、开启 Require branches to be up to date，并阻止 force-push 和删除。异常 push 基线、每日北京时间 03:17 的 `schedule`、手动 `workflow_dispatch` 均走 `ci-gate` 全量路径。两种门禁均在运行摘要记录 `mode` 与上游 job 结果。
- **CI E2E 分片与缓存**。两个分片各用一套独立的 Compose 栈和单个 Playwright worker。直接传入 `pnpm test:e2e --shard=<shard>/2`，镜像构建并发设为 4。Chromium 按 runner 系统、架构和 `pnpm-lock.yaml` 缓存，每片仍安装系统依赖。缓存预热和 `main` 上非 PR 全量运行的第 1 片使用 `IAM_E2E_BUILDX_CACHE=gha` 读写缓存。其余分片用 `gha-ro` 只读。`off` 或 `none` 禁用 GHA 缓存。未设置时，仅在 `CI=true` 且提供 `ACTIONS_CACHE_URL` 或 `ACTIONS_RESULTS_URL` 时自动使用 `gha`。
- **CI E2E 失败产物**：`e2e-diagnostics-shard-<shard>-<run_attempt>` 仅上传 `test-results/e2e/` 中的 `.log` 和 `playwright/` 目录内的产物，保留 7 天。运行上下文、Compose 环境和 Redis 快照留在 runner 上，PostgreSQL 快照随容器清理。
- **Pre-commit `lint-staged` 冲突恢复**：普通提交自动对暂存文件做安全修复、排版与 `git diff --cached --check`。若部分暂存文件的未暂存改动在自动还原时冲突导致提交中止，**保留其输出的备份 stash 并按提示核对恢复，严禁用全仓 `git add` 或清空 stash 掩盖冲突**。
