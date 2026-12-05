---
status: superseded
superseded-by: ADR-0063
---

# 将 Client Snapshot 一致性绑定到获取时刻

> 已由 [ADR-0063](0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md) 取代。Client Snapshot 使用短 TTL 缓存，读取失败时回源 PostgreSQL。以下保留原决策。

一次 Snapshot acquisition 固定 Client 状态、单协议配置与准入策略，敏感凭据由独立窄 reader 认证。选择获取时固定快照而非在每个后续协议副作用上加分布式写 fence，代价是已接受的在途操作仍可完成且配置切换存在传播窗口。实现契约见 [Client Snapshot README](../../apps/iam-backend/src/identity/client-snapshot/README.md)。

## 失效与恢复取舍

- **代际控制防旧回填**：共享 Redis control 的 epoch 与 generation 区分重建代际与失效顺序，阻止晚到回填与 ABA；Redis 读故障或有界重试后仍冲突时 fail-closed，拒绝绕过缓存控制直连数据库放行。
- **无自动失效 Outbox 的代价**：PostgreSQL 仅持配置事实，不维护额外 cache revision、自动失效 Outbox 或 restore incarnation；配置/状态/凭据写入提交后统一失效两类缓存（接受额外回源以省去字段差异矩阵）。代价是提交成功但缓存传播失败时，后续请求仍可能接受旧配置或旧凭据（与主动提供凭据宽限期不同），须由运维显式修复。
- **Redis 备份恢复窗口**：备份可能还原格式合法但过时的 control 与 payload，在线 bootstrap 无法识别这种回退；选择停流、排空、全量修复与独立核验，接受维护窗口代价，拒绝仅靠 TTL 或单次读新值认定恢复完成。
