# Ops

容器内运行 `/opt/shgas-iam/ops --help`。源码环境运行 `pnpm --filter @iam/backend iam-ops --help`。所有命令都读取 `IAM_OPS_*` 配置。进程环境变量优先于 `apps/iam-backend/env/ops/.env`。

## 数据库迁移

`ops db migrate` 使用 `IAM_OPS_DATABASE_URL` 连接 PostgreSQL，无需 Redis。容器入口默认将 `IAM_OPS_MIGRATIONS_FOLDER` 指向同级的 `migrations/`。从源码运行时，将它设为 `apps/iam-backend/src/platform/db/migrations` 的绝对路径。每个迁移目录都必须包含 `migration.sql`。重复执行保留已应用的迁移和业务数据。

## 初始化与重置

`ops seed init --input <file>` 复用 `initialize source` 的 JSON 文件、七项 `IAM_INITIAL_*` 凭据和 `IAM_OPS_PASSWORD_HASH_ROUNDS`。配置数据库和 `IAM_OPS_REDIS_URL`，并确保 Worker 已启用 `user-document` 和 `organization-document`。命令等待两个队列完成回填。若本轮新增失败任务，则停止。否则依次执行 `user-document verify-postgres` 和 `organization-document verify`。

**仅在非生产环境运行 `ops seed reset --confirm --input <file>`。** 先确认目标库、备份和并发写入者。部署流程负责拦截生产环境，命令不使用 `NODE_ENV` 判断。输入、凭据和运行配置通过校验后，命令清空 `public` 表并重置序列，在同一事务内恢复两种组织责任和六项系统配置。迁移账本保留。重新初始化在清空事务提交后执行。若重导失败，原数据不会自动恢复。

## Custom SSO 回调

```sh
ops client add-callback --client gds --callback https://gateway.example.test/sso/callback --redirect 'https://gateway.example.test/*'
ops client remove-callback --client gds --callback https://gateway.example.test/sso/callback --redirect 'https://gateway.example.test/*'
```

回调使用精确的 HTTP(S) 地址。回调和重定向模式各须至少保留一条。命令需要 PostgreSQL 和 Redis。每次提交后都会清除三个 Client 缓存键。若缓存驱逐失败，修复 Redis 后用同样的参数重跑即可。

以上命令接受 `--deadline-ms`，范围为 1 到 300000。回调默认 60000 毫秒，迁移和种子命令默认 300000 毫秒。种子的清空、初始化和等待共用一次期限，两次核验各自使用同样的期限。参数错误和重置前校验失败返回 2，执行失败返回 1。

恢复流程见[数据维护手册](../../../../../docs/releases/data-maintenance.md)，隔离与清理行为见[命令测试](../../../test-integration/ops)。
