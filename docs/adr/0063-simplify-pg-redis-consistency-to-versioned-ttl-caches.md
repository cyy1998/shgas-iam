---
status: accepted
---

# 以访问版本和短 TTL 缓存简化 PostgreSQL 与 Redis 一致性

PostgreSQL 是账号、Client 与目录文档持久事实的唯一权威。Redis 持有会话、登录限制与限流等短期运行状态，也承载可从 PostgreSQL 回源的读取缓存。取代 [ADR-0021](0021-bind-protocol-runtime-cache-consistency-to-snapshot-acquisition.md) 的缓存代际控制与人工修复，修订 [ADR-0025](0025-align-admin-mutation-results-with-committed-facts.md) 的跨存储恢复及 [ADR-0029](0029-check-subject-access-once-per-business-operation.md) 的账号访问机制。

## 决策与取舍

- **短 TTL 与提交后失效**。Client 配置、凭据和通用查找使用 `client-cache:v1:*`，默认 30 秒。账号访问使用 `iam:subject-access:v1:*`，默认 15 秒。已发布 Subject Facts 使用 `user-document:subject-facts:v2:*`，有效期 30 秒。缓存未命中、数据无效或 Redis 读取失败时查询 PostgreSQL。相关业务写入或 User Document 发布提交后尽力执行 `DEL`。
- **账号访问版本**。`user.access_version` 为 `BIGINT NOT NULL DEFAULT 1`。暂停、停用、删除、离职和全量撤销会话的密码重置在业务事务内递增版本。Session Kernel 保存含 `accessVersion` 的 `subjectContext`，Subject Access 每次操作核对账号状态、主体与会话版本。重新启用后，旧版本会话仍失效。访问版本取代 `subject_access_transition`、Redis 阻断屏障及文档发布后的多阶段协调。
- **提交后任务与审计**。`SourceUnitOfWork` 保留基于 `AsyncLocalStorage` 的嵌套事务保护。提交后任务统一尽力执行，移除全局回滚确认与 `afterCommit.required`。Admin 会话撤销或解除登录限制返回 Redis 作用结果。后续 PostgreSQL 审计写入失败时，记录结构化错误事件 `admin.login_state.audit_fallback`。
- **允许短暂读旧**。PostgreSQL 已提交而 Redis 删除失败时，旧条目可保留至到期。在途读取也可能在删除成功后回填旧值。接受自缓存写入起最长一个 TTL 的读旧窗口（15 至 30 秒），以及已获许可或快照的在途操作继续执行。Subject Facts 另有文档异步发布延迟。接受 Redis 作用完成但 PostgreSQL 审计缺失时，以结构化日志保留操作证据。
