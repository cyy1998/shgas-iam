---
status: accepted
---

# 以访问版本和短 TTL 缓存简化 PostgreSQL 与 Redis 一致性

PostgreSQL 保存账号、Client 与目录文档事实。访问版本与短 TTL 缓存取代 [ADR-0021](0021-bind-protocol-runtime-cache-consistency-to-snapshot-acquisition.md) 的缓存代际控制和人工修复，简化 [Admin 写入恢复](0025-align-admin-mutation-results-with-committed-facts.md)。[ADR-0066](0066-store-sessions-tokens-and-login-restrictions-in-postgres.md) 进一步移除账号访问缓存，将会话和登录限制与审计放入同一数据库事务。

## 决策与取舍

- **账号访问版本**。`user.access_version` 为 `BIGINT NOT NULL DEFAULT 1`。暂停、停用、删除、离职和需要使全部会话失效的密码重置在业务事务内递增版本。重新启用后旧版本会话仍失效。访问版本取代 `subject_access_transition`、Redis 阻断屏障和文档发布后的多阶段协调。参见 [ADR-0029](0029-check-subject-access-once-per-business-operation.md)。
- **读取缓存**。Client 配置、凭据和通用查找使用 `client-cache:v1:*`，已发布 Subject Facts 使用 `user-document:subject-facts:v2:*`，动态系统配置使用 `system-config:v1:section:*`。默认 TTL 为 30 秒。未命中、数据无效或 Redis 读取失败时查询 PostgreSQL。
- **提交后失效**。`SourceUnitOfWork` 保留嵌套事务保护。写入提交后尽力删除相关缓存。删除失败或在途读取回填时，旧值可保留到该条目的 TTL 到期。Subject Facts 另有文档异步发布延迟。账号访问资格直接由 PostgreSQL 判定。
