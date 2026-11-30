# 数据维护

用于修复、全量重建与核验 schema 1 的 User Document 与 Organization Document，以及恢复 Subject Access。操作前确认 Ops 制品与目标服务版本一致；完整参数选项与互斥约束直接查 `pnpm --filter @iam/ops iam-ops <group> --help`。

## 准备资源与选择操作

命令读私有 `apps/ops/.env`（进程环境优先），显式使用 `IAM_OPS_DATABASE_URL`，涉及 Redis 或队列时再配 `IAM_OPS_REDIS_URL`（核对 DB、queue 与 prefix 与运行中服务一致）。Ops 不启动 consumer，重建须保持匹配模块的 Worker 运行。

| 问题                                          | 操作入口                                          |
| --------------------------------------------- | ------------------------------------------------- |
| User Document Outbox/Rebuild/后处理积压或失败 | [User Document 日常修复](#user-document-日常修复) |
| 仅 Subject Access transition 或 Barrier 积压  | [Subject Access 恢复](#subject-access-恢复)       |
| 组织变更未展开、重建失败或过期 processing     | [组织搜索日常修复](#组织搜索日常修复)             |
| 文档缺失、损坏、首次构建或全量恢复            | [Document 全量重建](#document-全量重建)           |

**维护红线**：

1. 全量维护与版本切换期间**严禁混跑**不兼容的 reader、writer 或 Worker。
2. `status=enqueued`、`publication=not-verified`、队列为空或 `/healthz` 通过均不代表发布完成；完整性一律以对应 `verify*` 命令返回 `status=passed`（退出码 `0`）为准。
3. 源业务异常须经正式管理入口修正；**禁止手改派生文档（含 JSONB）、删除失败任务或 migration journal、重放业务写入，或手工将 Barrier 设为 `enabled` 绕过门禁**。

## User Document 日常修复

日常 repair 可在线运行，先回收过期 transition intent 并处理 Subject Access，再修复 Outbox、Rebuild State、持久 post-publication 与 Barrier（保持 `user-document` consumer 运行）：

```bash
pnpm --filter @iam/ops iam-ops user-document repair
```

- **后处理 5 次预算与 `exhausted`**：每个发布版本的后处理（Facts 缓存与 Barrier 更新）在普通消费与自动 repair 间共用最多 5 次自动尝试；超限任务进入 `exhausted` 并退出自动领取，依赖恢复后须人工显式触发（`failed` 或 `exhausted` 非零时命令非零退出；新版本发布才自动重置预算）：
  - **批量重置超限任务**：确认根因已修复后运行 `pnpm --filter @iam/ops iam-ops user-document repair -- --force --limit 500`（为本轮选中超限项重给 5 次预算并消耗第 1 次；超量则按报告分批重复）。
  - **精准重试单用户**：从日志或只读查询 `user_document_rebuild_state` 确认精确 `userId` 与 `version` 后运行 `pnpm --filter @iam/ops iam-ops user-document repair -- --retry-user-id 123 --retry-version 42`（目标须预算已耗尽且非活跃 processing）。
- 所有命令支持 `--deadline-ms <1..300000>`（默认 30000）；超时或中断不回滚已提交登记，按报告继续 repair。

## Subject Access 恢复

仅处理账号访问屏障积压时在线执行（不创建 BullMQ 队列，不重投文档）：

```bash
pnpm --filter @iam/ops iam-ops user-document repair -- --subject-access-only --limit 500
```

依次回收过期 pending intent、恢复 Redis transition 并修复 indexed Barrier backlog。数据库账号须具备 `subject_access_transition` 的 `SELECT`/`UPDATE` 及 authority 读权限且库中具备 stale scan partial index；`reaper` 失败立即退出并停止后续 Redis 恢复。`IAM_OPS_USER_DOCUMENT_REPAIR_STALE_SECONDS` 默认 300s（`--stale-before` 不改变 intent 过期阈值）。持续失败时核对账号事实与 Facts 发布状态，禁止用请求回填替代恢复。

## 组织搜索日常修复

队列 prefix 固定为 `iam`（须有运行中的 `organization-document` consumer，不可用 dashboard 代替）：

```bash
pnpm --filter @iam/ops iam-ops organization-document repair -- --limit 500
```

有界恢复 Outbox 与 Rebuild State 的 pending/failed/过期 processing（`IAM_OPS_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS` 默认 300s，确认旧处理停止后才传 `--stale-before`）。重建期间合法旧文档仍可读。

## Document 全量重建

适用于首次构建、整体损坏或全量恢复。先准备匹配版本、可恢复备份与容量窗口，按差异表对目标类型执行同一 4 步 SOP：

| 维度       | User Document                                                                                          | Organization Document                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| 停流与排空 | 停用户搜索/详情、Admin 用户与任职详情、消费 Facts/Barrier 的认证/SSO/OIDC/Gateway 及全部用户相关写入口 | 停组织搜索/详情、Integration/Admin 全部组织写入口与脚本                             |
| 保留消费者 | 唯一匹配版本的 `user-document` Worker                                                                  | 唯一匹配版本的 `organization-document` Worker                                       |
| 全量登记   | `pnpm --filter @iam/ops iam-ops user-document backfill`                                                | `pnpm --filter @iam/ops iam-ops organization-document backfill -- --batch-size 500` |
| 完整核验   | 依次跑 `user-document verify-postgres -- --batch-size 500` 与 `verify-redis -- --batch-size 500`       | `pnpm --filter @iam/ops iam-ops organization-document verify`                       |

1. **停流与排空**：按上表关闭读写、直连、重试与旧任务，确认在途源事务与旧队列排空，仅保留受控匹配 Worker。
2. **全量登记并等待收敛**：执行对应 `backfill`（覆盖含停用、暂停、删除在内的全部源对象，已删除对象须发布带版本墓碑而非缺行）；若命令提前退出须重跑 `backfill`，唤醒失败走日常 `repair`，等待全部任务收敛。
3. **只读完整性核验**：在独立进程运行上表全部 `verify*` 命令（`REPEATABLE READ READ ONLY`，不写库不入队），全部返回 `status=passed` 且退出码 `0` 方可通过；任一缺行、损坏、版本/凭据不符或超时均须保持停流，修复后从头重跑全量核验。
4. **受控验收与放流**：仅开放受控入口验证核心变更传播与查询（不清理无关会话），清理测试数据并等待收敛后再重过全部 `verify*` 门禁，通过后恢复公共流量。

## 周期任务与监控

两类文档均内置于对应 Worker 模块的周期 repair（仅对应 consumer 与开关同开时生效，dashboard-only 不启动；已有外部同类 cron 须停用；需停流切换时停 Worker 或关开关重启并等在途退出）：

| 配置                 | User Document 环境变量                        | Organization Document 环境变量                        | 源码默认 |
| -------------------- | --------------------------------------------- | ----------------------------------------------------- | -------- |
| 自动恢复开关         | `IAM_WORKER_USER_DOCUMENT_REPAIR_ENABLED`     | `IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_ENABLED`     | `false`  |
| 轮间间隔（毫秒）     | `IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS` | `IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_INTERVAL_MS` | `60000`  |
| 单轮各阶段限额       | `IAM_WORKER_USER_DOCUMENT_REPAIR_LIMIT`       | `IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_LIMIT`       | `500`    |
| 单轮命令预算（毫秒） | `IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS` | `IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_DEADLINE_MS` | `30000`  |

dev/prod Compose 的独立 Worker 默认开启对应开关。普通失败留待下轮，清理失败停止后续自动轮次须排查重启；自动轮次不使用 `--force`，`exhausted` 仍须人工处理。

| 观察项                                                    | 需要告警或处置的情况                                                    |
| --------------------------------------------------------- | ----------------------------------------------------------------------- |
| repair 调度与事件                                         | 缺失 `*.repair.started`/完成事件，或连续非零退出                        |
| Subject Access reaper / transition recovery               | `rolledBack` 异常突增，`failed`/`deferred` 持续非零                     |
| Barrier `repairBacklogCount` / `repairBacklogOldestAgeMs` | 数量或最老年龄持续增长（仅覆盖 Redis 索引积压，不含 PG pending intent） |
| `repairBacklogMetricsAvailable=false`                     | 监控观察不可用，不可当作零积压，须先恢复依赖                            |
| Outbox / Rebuild State / postPublication                  | 任一阶段持续不收敛，或 `exhausted > 0`（须人工处理）                    |

观察失败不一定使 repair 非零退出，切勿仅依赖退出码告警。
