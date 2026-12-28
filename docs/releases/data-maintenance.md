# 数据维护

用于修复、全量重建与核验 schema 2 的 User Document 与 Organization Document。操作前阅读[运维通用约定](ops-conventions.md)，使用目标服务的 `IAM_BACKEND_IMAGE` 运行一次性 [Ops 容器](deployment.md#一次性-ops-维护环境)。源码执行时用 `pnpm --filter @iam/backend iam-ops <group> --help`。

## 准备资源与选择操作

源码命令读私有 `apps/iam-backend/env/ops/.env`，进程环境优先。设置 `IAM_OPS_DATABASE_URL`。文档命令和源数据初始化只使用 PostgreSQL。`seed reset` 和客户端缓存操作另需校验 `IAM_OPS_REDIS_URL`。Ops 不启动 consumer，重建须保持匹配模块的 Worker 运行。

| 问题                                  | 操作入口                                          |
| ------------------------------------- | ------------------------------------------------- |
| 同时检查用户和组织文档，按需回填      | [文档同步](#文档同步)                             |
| 用户文档积压、死信或登记后任务丢失    | [User Document 日常修复](#user-document-日常修复) |
| 组织变更未展开、重建失败或任务丢失    | [组织搜索日常修复](#组织搜索日常修复)             |
| 文档缺失、损坏、首次构建或全量恢复    | [Document 全量重建](#document-全量重建)           |
| 从 BullMQ 迁移至 pg-boss 或放流前回退 | [目录文档 v2 维护窗口](#目录文档-v2-维护窗口)     |

**维护红线**：

1. 全量维护与版本切换期间**严禁混跑**不兼容的 reader、writer 或 Worker。
2. `status=enqueued`、`publication=not-verified`、队列为空或 `/healthz` 通过均不代表发布完成；以对应 `verify*` 命令或 `document sync` 的最终核验结果为准。确认 `status=passed` 且退出码为 `0`。
3. 通过正式管理入口修正源业务异常。禁止手改派生文档（含 JSONB）、删除失败任务或 migration journal，以及重放业务写入。

## 文档同步

运行 `pnpm --filter @iam/backend iam-ops document sync`，并发只读核验两类文档。两类都通过时退出码为 0。发现差异时退出码为 1，日志列出各类计数和失败码。在线核验时先排除仍在传播的变更。

1. 如需回填，按[全量重建](#document-全量重建)要求停止两类读写和其他生产者，排空在途事务与旧任务，处理死信。保留匹配版本的 `user-document` 和 `organization-document` Worker。
2. 运行 `pnpm --filter @iam/backend iam-ops document sync --writers-stopped --drained`。两个参数仅确认你已完成准备工作。同一数据库只允许一个维护模式的 `document sync` 运行。命令会检查积压、未发布目标和死信。两类都通过时跳过回填。只有缺行或内容与源数据不符时，才对有差异的类型各全量回填一次。源数据异常、约束缺失、孤儿文档、未发布版本或未知失败码都会阻止两类回填。
3. 等待 Worker 发布和两类复核通过，再按全量重建流程验收、放流。全程共用 `--deadline-ms`，范围为 1 至 300000 毫秒，默认 300000。超时、任务失败或复核仍有差异时保持停流。已提交的批次会保留，先检查[积压与死信](#周期任务与监控)，排除故障后重新核验。

## User Document 日常修复

保持 `user-document` Worker 运行。先检查[积压与死信](#周期任务与监控)并修复数据或环境问题，再执行补发。

```bash
pnpm --filter @iam/backend iam-ops user-document repair
```

- 用 `--limit` 限制本轮处理量。`IAM_OPS_USER_DOCUMENT_REPAIR_STALE_SECONDS` 默认 300 秒。确认旧处理已停止后，可用 `--stale-before` 指定时间。
- 用 `--deadline-ms` 设置本轮预算（1 至 300000 毫秒，默认 30000）。超时或中断后，按报告继续修复。入队失败时，当前事务回滚。
- 日志中的 `publication=not-verified` 表示登记或重放已提交。等待 Worker 发布，再用 `user-document verify-postgres` 核验。

## 组织搜索日常修复

保持 `organization-document` Worker 运行。修复原因后执行下列命令。

```bash
pnpm --filter @iam/backend iam-ops organization-document repair --limit 500
```

`IAM_OPS_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS` 默认 300 秒。两种 `repair` 均按 `dirty_at` 选出超时未发布的目标。若该版本仍在排队、重试、执行或死信队列中，跳过补发。随后分别重放来自该类展开、重建和巡检队列的到期死信。`--limit` 分别限制补发量与各来源的重放量。重建期间旧文档仍可读。

如果源数据已变更，但展开任务及其死信均已消失，`repair` 无法找回这次变更。此时执行[全量重建](#document-全量重建)。部门名称或路径变更可能同时影响组织与用户。核验报告只列有限的样本，不可将其当作完整修复清单。

## Document 全量重建

适用于首次构建、整体损坏或全量恢复。先准备匹配版本、可恢复备份与容量窗口，按差异表对目标类型执行同一 4 步 SOP：

| 维度       | User Document                                                                                       | Organization Document                                                                |
| ---------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 停流与排空 | 停用户搜索与详情、Admin 用户与任职详情、依赖 User Document 的准入和资料披露，以及全部用户相关写入口 | 停组织搜索与详情、Integration 和 Admin 的全部组织写入口及脚本                        |
| 保留消费者 | 唯一匹配版本的 `user-document` Worker                                                               | 唯一匹配版本的 `organization-document` Worker                                        |
| 全量登记   | `pnpm --filter @iam/backend iam-ops user-document backfill`                                         | `pnpm --filter @iam/backend iam-ops organization-document backfill --batch-size 500` |
| 完整核验   | `pnpm --filter @iam/backend iam-ops user-document verify-postgres --batch-size 500`                 | `pnpm --filter @iam/backend iam-ops organization-document verify`                    |

1. **停流与排空**：按上表关闭读写、直连、重试与旧任务，确认在途源事务与旧队列排空，仅保留受控匹配 Worker。
2. **全量登记并等待收敛**：执行对应 `backfill`（覆盖含停用、暂停、删除在内的全部源对象，已删除对象须发布带版本墓碑而非缺行）；若命令提前退出须重跑 `backfill`，已登记版本缺任务时走日常 `repair`，等待全部任务收敛。
3. **只读完整性核验**：在独立进程运行上表全部 `verify*` 命令（`REPEATABLE READ READ ONLY`，不写库不入队），全部返回 `status=passed` 且退出码 `0` 方可通过；任一缺行、损坏、版本不符或超时均须保持停流，修复后从头重跑全量核验。
4. **受控验收与放流**：重建 User Document 时，等待旧 Subject Facts 缓存条目到期（30 秒）。开放受控入口验证核心变更传播与查询。清理测试数据并等待收敛后，重新运行核验命令，通过后恢复公共流量。

## 目录文档 v2 维护窗口

### 停流迁移与放流门禁

1. 停止业务写入、任职扫描、回填和其他生产者。保持旧消费者运行，排空两类队列。处理全部失败任务，运行旧版的用户与组织完整核验。仍有 v1 数据时，先用支持 v2 的旧版本完成全量重建。确认旧 Outbox 和重建状态均完成，再停掉旧 Worker 和所有旧进程。
2. 备份 PostgreSQL、旧版本制品和配置，记录恢复点。迁移检查失败须先在旧版补齐工作，禁止手改状态绕过检查。应用库与 pg-boss 必须在同一主库，迁移身份须有建 schema、表、函数和索引的权限。
3. 运行目标制品的 `ops db migrate`。源码环境可用 `pnpm --filter @iam/backend db:migrate`。应用迁移保留两类文档和删除墓碑，初始化目标版本，移除四张辅助表。随后安装 pg-boss schema 和队列。第二步失败时保持停流，修复后重跑同一命令。不要只运行 Drizzle 迁移。
4. 启动匹配的新版本 Worker、API 与 Ops。确认两类 Worker 就绪。检查积压、死信、未发布目标，执行双核验。再用受控写入验证新增、修改、删除和组织子树传播。待缓存到期和双核验通过后恢复流量。

### 放流前回退至旧版

旧制品依赖已删除的表。放流前回退须先停掉所有新进程，再恢复维护前数据库快照与匹配的旧版本制品、配置。重新核验后方可放流。若已恢复写入，禁止用旧快照直接覆盖新数据。先停写，保存现状并评估增量恢复或向前修复。保留会话撤销记录与无关 Redis 数据。

## 周期任务与监控

pg-boss 为启用的每类文档登记两项检查。每 5 分钟检查一次死信、超过 5 分钟的队列工作和未发布目标。出现 `Document work requires attention` 时按类型排查。每天北京时间 03:00 核对用户，03:30 核对组织。出现 `Document verification found differences` 时先排除正在传播的变更，再运行独立核验。巡检不自动回填。若 Worker 停机，巡检也会暂停，须独立监控进程和检查任务的最后完成时间。

巡检与业务处理共用 Worker 数据库连接池，单次执行预算为 15 分钟。核验差异记为警告，执行失败、死信和积压记为错误。上线前需要用实际数据规模验证核验耗时与连接占用。

按死信的 `source_id` 关联 Worker 日志的 `jobId`。对处理器返回的失败，查看 `source_output` 中的 `operation` 和 `error`。数据库错误另有 `sqlState`。源请求带有 `requestId` 或 `traceId` 时可追溯到对应 API 请求。不要将原始任务载荷或数据库错误详情复制到日志。

用以下只读查询检查业务任务。死信按 `source_name` 区分来源。已失败的原任务可能在重放后继续保留，确认恢复还要看死信和目标版本。

```sql
SELECT name, source_name, state, count(*), min(created_on) AS oldest
FROM pgboss.job
WHERE name IN ('user-expand', 'user-rebuild', 'organization-expand', 'organization-rebuild',
               'user-document-check', 'organization-document-check', 'document-dead')
  AND state IN ('created', 'retry', 'active', 'failed')
GROUP BY name, source_name, state;

SELECT 'user' AS kind, count(*), min(dirty_at) FROM user_document WHERE dirty_at IS NOT NULL
UNION ALL
SELECT 'organization', count(*), min(dirty_at) FROM organization_document WHERE dirty_at IS NOT NULL;
```

未消费的展开、重建任务与死信保留 3650 天，已完成任务保留 7 天。删除生效前，旧文档仍可能参与资料读取和应用准入。涉及撤权的异常优先限制相关入口，再从源数据核验和恢复。详见[调度决策](../engineering/document-scheduling-rfc.md)。

排查 Integration API 的目录搜索与详情 `503` 时，按 `requestId` 关联 `api.error.handled` 日志。详情日志以路由模板记录路径。诊断阶段 `queue` 表示等待处理槽位或数据库连接超过 5 秒 HTTP 预算，过期请求跳过目录 SQL；`query` 表示执行阶段失败或超时，数据库故障可带 `sqlState`（语句超时为 `57014`）；`integrity` 表示发布数据完整性失败，可带内部文档 ID 与失败字段路径。读取池的语句超时为 2 秒，已开始的操作在实际结束后释放容量。诊断仅记录白名单元数据，按失败字段与全列门禁定位问题，避免从日志采集 Filter、SQL 或文档负载。
