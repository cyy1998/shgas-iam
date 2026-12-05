# 数据维护

用于修复、全量重建与核验 schema 2 的 User Document 与 Organization Document。操作前阅读[运维通用约定](ops-conventions.md)，使用目标服务的 `IAM_BACKEND_IMAGE` 运行一次性 [Ops 容器](deployment.md#一次性-ops-维护环境)。源码执行时用 `pnpm --filter @iam/backend iam-ops <group> --help`。

## 准备资源与选择操作

源码命令读私有 `apps/iam-backend/env/ops/.env`，进程环境优先。设置 `IAM_OPS_DATABASE_URL`。操作涉及 Redis 或队列时，再设置 `IAM_OPS_REDIS_URL` 并核对 DB、队列和前缀与运行中服务一致。Ops 不启动 consumer，重建须保持匹配模块的 Worker 运行。

| 问题                                             | 操作入口                                          |
| ------------------------------------------------ | ------------------------------------------------- |
| User Document Outbox 或 Rebuild State 积压或失败 | [User Document 日常修复](#user-document-日常修复) |
| 组织变更未展开、重建失败或过期 processing        | [组织搜索日常修复](#组织搜索日常修复)             |
| 文档缺失、损坏、首次构建或全量恢复               | [Document 全量重建](#document-全量重建)           |
| 从 v1 升级到 v2 或放流前回退                     | [目录文档 v2 维护窗口](#目录文档-v2-维护窗口)     |

**维护红线**：

1. 全量维护与版本切换期间**严禁混跑**不兼容的 reader、writer 或 Worker。
2. `status=enqueued`、`publication=not-verified`、队列为空或 `/healthz` 通过均不代表发布完成；完整性一律以对应 `verify*` 命令返回 `status=passed`（退出码 `0`）为准。
3. 通过正式管理入口修正源业务异常。禁止手改派生文档（含 JSONB）、删除失败任务或 migration journal，以及重放业务写入。

## User Document 日常修复

保持 `user-document` consumer 运行。在线补发 Outbox 与 Rebuild State 中待处理、失败或过期任务的唤醒。

```bash
pnpm --filter @iam/backend iam-ops user-document repair
```

- 用 `--limit` 限制本轮处理量。`IAM_OPS_USER_DOCUMENT_REPAIR_STALE_SECONDS` 默认 300 秒。确认旧处理已停止后，可用 `--stale-before` 指定时间。
- 用 `--deadline-ms` 设置本轮预算（1 至 300000 毫秒，默认 30000）。超时或中断后，按报告继续修复。唤醒失败时命令非零退出，持久任务可在后续轮次重试。
- 日志中的 `publication=not-verified` 表示登记或唤醒已完成。等待 Worker 发布，再用 `user-document verify-postgres` 核验。

## 组织搜索日常修复

队列 prefix 固定为 `iam`（须有运行中的 `organization-document` consumer，不可用 dashboard 代替）：

```bash
pnpm --filter @iam/backend iam-ops organization-document repair --limit 500
```

有界恢复 Outbox 与 Rebuild State 的 pending/failed/过期 processing（`IAM_OPS_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS` 默认 300s，确认旧处理停止后才传 `--stale-before`）。重建期间合法旧文档仍可读。

## Document 全量重建

适用于首次构建、整体损坏或全量恢复。先准备匹配版本、可恢复备份与容量窗口，按差异表对目标类型执行同一 4 步 SOP：

| 维度       | User Document                                                                                       | Organization Document                                                                |
| ---------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 停流与排空 | 停用户搜索与详情、Admin 用户与任职详情、依赖 User Document 的准入和资料披露，以及全部用户相关写入口 | 停组织搜索与详情、Integration 和 Admin 的全部组织写入口及脚本                        |
| 保留消费者 | 唯一匹配版本的 `user-document` Worker                                                               | 唯一匹配版本的 `organization-document` Worker                                        |
| 全量登记   | `pnpm --filter @iam/backend iam-ops user-document backfill`                                         | `pnpm --filter @iam/backend iam-ops organization-document backfill --batch-size 500` |
| 完整核验   | `pnpm --filter @iam/backend iam-ops user-document verify-postgres --batch-size 500`                 | `pnpm --filter @iam/backend iam-ops organization-document verify`                    |

1. **停流与排空**：按上表关闭读写、直连、重试与旧任务，确认在途源事务与旧队列排空，仅保留受控匹配 Worker。
2. **全量登记并等待收敛**：执行对应 `backfill`（覆盖含停用、暂停、删除在内的全部源对象，已删除对象须发布带版本墓碑而非缺行）；若命令提前退出须重跑 `backfill`，唤醒失败走日常 `repair`，等待全部任务收敛。
3. **只读完整性核验**：在独立进程运行上表全部 `verify*` 命令（`REPEATABLE READ READ ONLY`，不写库不入队），全部返回 `status=passed` 且退出码 `0` 方可通过；任一缺行、损坏、版本/凭据不符或超时均须保持停流，修复后从头重跑全量核验。
4. **受控验收与放流**：重建 User Document 时，等待旧 Subject Facts 缓存条目到期（30 秒）。开放受控入口验证核心变更传播与查询。清理测试数据并等待收敛后，重新运行核验命令，通过后恢复公共流量。

## 目录文档 v2 维护窗口

### 停流迁移与放流门禁

1. 按[全量重建](#document-全量重建)停流排空，停止全部旧版 API 与 Worker。记录回退点，保留可恢复的 PostgreSQL 快照及匹配的旧版制品和配置。旧版若依赖独立 Redis 读取状态，按该版本手册准备对应备份。
2. 在停流期间用目标制品的正式迁移命令 `pnpm --filter @iam/backend db:migrate` 应用 v2 DDL（连接与凭据用[部署手册](deployment.md)的私有配置）。迁移先移除旧 JSONB 约束、索引与组织可见性约束，再添加拆列。用户 `search_visible` 使用临时 `DEFAULT false` 加列，回填后移除默认值。全部旧物理行（包括旧布局中已标记为 `schema_version = 2` 的记录）置为不可见、标记为第 1 代，并保留主键等身份及 `source_version`。随后删除旧 `document` 列并安装 v2 `CHECK` 和索引。确认两类迁移均成功后才启动消费者。
3. 启动唯一受控的匹配版本 Worker，启用两类 Document consumer。执行[全量重建](#document-全量重建)表中的两种 `backfill`，为活对象和已删除对象登记高于现有发布版本及 Rebuild State 版本的 `sourceVersion`。等待 Outbox 与 Rebuild State 收敛、文档与墓碑发布。
4. 在独立进程运行 `user-document verify-postgres` 与 `organization-document verify`，两者均须返回 `status=passed` 且退出码为 0。核对两表无旧代行且 v2 约束已生效。按[全量重建](#document-全量重建)完成受控验收再恢复读写与常态调度。

### 放流前回退至 v1

保持停流并排空 v2 Worker 和受控验收客户端。恢复维护前 PostgreSQL 快照与匹配的 v1 制品和配置。按所回退版本的 Git 手册恢复其读模型运行状态并独立核验，通过后再放流。保留其他 Redis owner 的数据，禁止全库清理或恢复已经撤销的会话。历史手册见[文档维护方式](../index.md#维护方式)。

## 周期任务与监控

两类文档均内置于对应 Worker 模块的周期 repair（仅对应 consumer 与开关同开时生效，dashboard-only 不启动；已有外部同类 cron 须停用；需停流切换时停 Worker 或关开关重启并等在途退出）：

用户与组织分别通过 `IAM_WORKER_USER_DOCUMENT_REPAIR_ENABLED` 与 `IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_ENABLED` 启停自动恢复。每组的 `INTERVAL_MS` 控制轮间间隔，`LIMIT` 限制单轮各阶段处理量，`DEADLINE_MS` 限制单轮预算。预算不得超过间隔。变量默认值与约束见 [Worker env](../../apps/iam-backend/src/surfaces/worker/env.ts)，Compose 开关见[生产应用配置](../../docker/compose.prod.apps.yaml)与[开发配置](../../docker/compose.dev.yaml)。

普通失败留待下轮。进程清理失败会停止后续轮次，排查后重启。

监控 `user_document.repair` 与 `organization_document.repair` 事件。关注缺失的启动或完成事件、连续非零退出，以及 Outbox 或 Rebuild State 持续未收敛。按对应的日常修复流程处理。

排查 Integration API 的目录搜索与详情 `503` 时，按 `requestId` 关联 `api.error.handled` 日志。详情日志以路由模板记录路径。诊断阶段 `queue` 表示等待处理槽位或数据库连接超过 5 秒 HTTP 预算，过期请求跳过目录 SQL；`query` 表示执行阶段失败或超时，数据库故障可带 `sqlState`（语句超时为 `57014`）；`integrity` 表示发布数据完整性失败，可带内部文档 ID 与失败字段路径。读取池的语句超时为 2 秒，已开始的操作在实际结束后释放容量。诊断仅记录白名单元数据，按失败字段与全列门禁定位问题，避免从日志采集 Filter、SQL 或文档负载。
