---
status: accepted
---

# 将人工维护入口与常驻 Worker 分离

一次性人工维护由独立 `apps/ops`（`iam-ops` CLI）与同版本制品承担，Worker 保留常驻消费与内置周期 repair。原方案将人工命令耦合在 Worker 中，故障恢复仍受常驻应用交付边界制约；拆分后可在 Worker 停机时独立启动维护命令，代价是增加一个 workspace、同版本镜像与维护 Compose。

## 决策与取舍

- **维护逻辑留归各领域 owner**：文档与会话 owner 通过公开 `/maintenance` 暴露重建、修复与核验能力，底层的 PG 单次连接与取消归 `@iam/db/maintenance`，离线 Redis 与关闭归 `@iam/runtime/maintenance`。Ops 与 Worker 仅做薄装配并各自解释参数与退出码，接受少量 app-local 接线，避免新建吸纳所有领域的中心运维包。
- **直接切换无别名**：人工命令与自动化直接切至 `iam-ops` 与独立 `IAM_OPS_*` 配置，不保留旧 Worker 命令转发或配置别名；`backfill` 与部分 `repair` 仅登记或唤醒任务，最终收敛仍依赖匹配版本的 consumer。用法见 [Ops README](../../apps/iam-backend/src/surfaces/ops/README.md)。
