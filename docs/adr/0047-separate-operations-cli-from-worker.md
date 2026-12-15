---
status: accepted
---

# 将人工维护入口与常驻 Worker 分离

运维人员需要在 Worker 停机时独立运行维护命令。Worker 负责常驻消费与周期 repair。Ops CLI 单独启动，只装配当前命令所需的资源。

## 决策与取舍

- `apps/iam-backend/src/entry/ops.ts` 构建为 `dist/ops/index.js`。生产 [Ops Compose](../../docker/compose.prod.ops.yaml) 从目标应用使用的 `IAM_BACKEND_IMAGE` 启动一次性进程，注入独立的 `IAM_OPS_*` 配置。Ops 与 Worker 共享工作区和发布镜像，各自拥有启动入口、配置与资源生命周期。
- 文档重建、修复与核验由文档模块提供。会话模块提供 PostgreSQL 离线盘点、清理与核验，范围见 [ADR-0066](0066-store-sessions-tokens-and-login-restrictions-in-postgres.md)。Client 缓存按 [ADR-0063](0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md) 回源并到期。PostgreSQL 单次连接与取消归 `platform/db/maintenance`，资源关闭归 `platform/runtime/maintenance`。Ops 负责参数、资源装配与退出码。
- `backfill` 与部分 `repair` 只登记或唤醒任务，最终发布仍依赖匹配版本的 Worker。人工命令与自动化统一使用 `iam-ops`。参见 [Ops README](../../apps/iam-backend/src/surfaces/ops/README.md)。
