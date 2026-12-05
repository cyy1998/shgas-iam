# Ops

一次性人工维护 CLI（`iam-ops`），不启动 consumer、HTTP 或 Bull Board（常驻消费与周期 repair 归 [Worker](../worker/README.md)）。完整分组、子命令与参数选项直接查看 `--help`（不连接外部资源）：

```bash
pnpm --filter @iam/backend iam-ops --help
pnpm --filter @iam/backend iam-ops <group> --help
```

[bootstrap.ts](bootstrap.ts) 注册命令，在加载命令时注入对应的维护操作或资源工厂。命令适配器负责参数、退出码和结果呈现，业务操作由各核心模块提供。

## 环境与隔离约定

- 按 [.env.example](../../../env/ops/.env.example) 准备私有 `apps/iam-backend/env/ops/.env`；CLI 统一使用 `IAM_OPS_*` 前缀（已有进程变量优先），**不读取 Worker 的 `.env`**，私有配置不得提交到 Git 或进入镜像。
- 仅按目标命令最小化装配资源：仅访问 PostgreSQL 的命令不要求 Redis，仅访问 Redis 的命令只需 `IAM_OPS_REDIS_URL`。生产 Compose 使用与目标应用相同的 `IAM_BACKEND_IMAGE`，以 `dist/ops/index.js` 启动维护进程。参见[一次性 Ops 维护环境](../../../../../docs/releases/deployment.md#一次性-ops-维护环境)。
- 运维步骤与停流门禁见[数据维护](../../../../../docs/releases/data-maintenance.md)、[登录与会话](../../../../../docs/releases/authentication-and-session.md)与[首次部署初始化](../../../../../docs/releases/deployment.md#首次部署)；数据库迁移仍走 `@iam/backend db:migrate`，网关发布仍走 HTTP API。

## 初始化与目录文档

- `iam-ops initialize source --input <file>` 先提交初始源事实，再登记用户与组织文档回填。等待匹配版本的 Worker 完成发布。
- `iam-ops user-document verify-postgres` 与 `iam-ops organization-document verify` 只读核验 PostgreSQL。回填和日常修复依赖 PostgreSQL 与 Redis 队列。参见[数据维护](../../../../../docs/releases/data-maintenance.md)。

## 任职只读诊断

`iam-ops employment verify` 调用[任职校验](../../directory/employment/verify.ts)，在 PostgreSQL 只读事务中全库核对任职状态、父岗位/组织完整性、日期区间、已结束截止日、重复开放任职与多条开放主任职（无范围或自动修复选项）；`passed` 退出 0，存在阻断项退出 1 并按类别列出 ID。历史墓碑单独计数且不因缺少结束时间阻断；异常须经正式管理入口修复后重验。

## 审计规范化

`iam-ops audit-action <inventory|apply|verify>` 使用 `IAM_OPS_DATABASE_URL`。先用只读的 `inventory` 盘点历史 action。确认审计写入已停止后，传 `--writers-stopped` 执行 `apply`，再用只读的 `verify` 核验。

## 旧版 Redis 缓存清理

`iam-ops legacy-cache <inventory|apply|verify>` 使用 `IAM_OPS_REDIS_URL`。默认处理全部旧版缓存，可用 `--owner` 选择 `client-cache`、`client-snapshot`、`subject-access` 或 `subject-facts`。默认超时为 300000 毫秒，可用 `--deadline-ms` 调整。

用只读的 `inventory` 盘点。确认旧版缓存写入已停止后，执行 `apply --writers-stopped`，再用只读的 `verify` 确认匹配数为零。退出码 0 表示完成，1 表示操作失败或核验仍有匹配，2 表示参数无效。保留数据需独立比对清理前后的基线。参见[切换到账号访问版本](../../../../../docs/releases/deployment.md#切换到账号访问版本)。
