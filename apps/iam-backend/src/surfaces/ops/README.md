# Ops

容器内运行 `/opt/shgas-iam/ops --help`。源码环境运行 `pnpm --filter @iam/backend iam-ops --help`。所有命令都读取 `IAM_OPS_*` 配置。进程环境变量优先于 `apps/iam-backend/env/ops/.env`。

## 数据库迁移

`ops db migrate` 使用 `IAM_OPS_DATABASE_URL` 连接 PostgreSQL，无需 Redis。容器入口默认将 `IAM_OPS_MIGRATIONS_FOLDER` 指向同级的 `migrations/`。从源码运行时，将它设为 `apps/iam-backend/src/platform/db/migrations` 的绝对路径。每个迁移目录都必须包含 `migration.sql`。Drizzle 完成应用迁移后，pg-boss 安装或升级队列。重复执行保留已应用的迁移和业务数据。

首次[迁移存量 SSO Secret](../../../../../docs/releases/authentication-and-session.md#sso-客户端密钥切换) 时，给迁移进程提供与 SSO API、Admin API 一致的 pepper 和当前版本。配置缺失或无效会使迁移回滚，修正后可重试。

## 初始化与重置

`ops seed init --input <file>` 复用 `initialize source` 的 JSON 文件、七项 `IAM_INITIAL_*` 凭据和 `IAM_OPS_PASSWORD_HASH_ROUNDS`。Ops 只需连接 PostgreSQL。确保 Worker 已配置 Redis 并启用 `user-document` 和 `organization-document`。命令等待两类文档的展开和重建任务排空，且所有文档都已发布到目标版本。本轮新增失败任务时命令会停止。排空后依次执行 `user-document verify-postgres` 和 `organization-document verify`。

**仅在非生产环境运行 `ops seed reset --confirm --input <file>`。** 先确认目标库、备份和并发写入者。部署流程负责拦截生产环境，命令不使用 `NODE_ENV` 判断。清库前仍须校验 `IAM_OPS_REDIS_URL`。输入、凭据和运行配置通过校验后，命令清空文档队列任务、`public` 表并重置序列，在同一事务内恢复两种组织责任和六项系统配置。迁移账本保留。重新初始化在清空事务提交后执行。若重导失败，原数据不会自动恢复。

## 文档维护

`ops document sync` 默认并发只读核验用户和组织文档。日志只列统计和失败码，不列样本。两类均通过时返回 0，发现差异或执行失败时返回 1。

按[文档同步流程](../../../../../docs/releases/data-maintenance.md#文档同步)停流、停写并排空旧任务后，保留匹配的 Worker，运行 `ops document sync --writers-stopped --drained`。仅当全部差异都是缺行或可重建的内容偏差时，命令才对受影响的类型各全量回填一次，等待发布后再并发核验两类文档。全程共用一次 `--deadline-ms`，默认 300000 毫秒。Ops 仅连接 PostgreSQL。

在目标 PostgreSQL 库检查积压和死信。按 `source_name` 区分死信的来源队列。

```sql
SELECT name, source_name, state, count(*), min(created_on) AS oldest
FROM pgboss.job
WHERE name IN ('user-expand', 'user-rebuild', 'organization-expand', 'organization-rebuild', 'document-dead')
  AND state IN ('created', 'retry', 'active', 'failed')
GROUP BY name, source_name, state;
```

修复故障原因后运行 `ops user-document repair` 或 `ops organization-document repair`。命令跳过仍在队列或死信中的目标，按原目标版本补发缺失的重建任务，并用 pg-boss 重放该类文档的死信。`--stale-before` 指定截止时间，默认取 5 分钟前。重建补发按首次待更新时间筛选，死信按进入死信队列的时间筛选。`--limit` 分别限制重建补发数量和每个来源队列的重放数量。

若展开任务已丢失，运行 `ops user-document backfill` 或 `ops organization-document backfill`，按当前源数据全量回填。每批登记目标版本与入队在同一事务内提交。`repair` 和 `backfill` 返回成功只表示任务已提交。等待 Worker 消费后，运行 `ops user-document verify-postgres` 和 `ops organization-document verify` 核验最终内容。核验报告中的样本仅供定位问题。

## Custom SSO 回调

```sh
ops client add-callback --client gds --callback https://gateway.example.test/sso/callback --redirect 'https://gateway.example.test/*'
ops client remove-callback --client gds --callback https://gateway.example.test/sso/callback --redirect 'https://gateway.example.test/*'
```

回调使用精确的 HTTP(S) 地址。回调和重定向模式各须至少保留一条。命令需要 PostgreSQL 和 Redis。每次提交后都会清除三个 Client 缓存键。若缓存驱逐失败，修复 Redis 后用同样的参数重跑即可。

以上命令接受 `--deadline-ms`，范围为 1 到 300000。回调默认 60000 毫秒，迁移和种子命令默认 300000 毫秒。种子的清空、初始化和等待共用一次期限，两次核验各自使用同样的期限。参数错误和重置前校验失败返回 2，执行失败返回 1。

恢复流程见[数据维护手册](../../../../../docs/releases/data-maintenance.md)，隔离与清理行为见[命令测试](../../../test-integration/ops)。
