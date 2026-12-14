---
status: accepted
---

# 将会话、令牌和临时登录限制存入 PostgreSQL

账号写入和审计已在 PostgreSQL 中。原先 Redis 保存登录状态，密码重置提交后可能撤销失败，管理员下线成功后也可能缺少审计。把这些写入放进同一事务，调用方只需处理提交成功、失败或响应丢失。

本决策修订 [ADR-0035](0035-unify-user-and-client-session-lifecycles.md) 的会话存储和授权码兑换规则，以及 [ADR-0063](0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md) 的账号访问缓存和审计规则。

## 状态归属

PostgreSQL 18.4 是以下状态的唯一权威。

- `UserSession`、`ClientSession`、`AccessToken`、`RefreshTokenFamily` 和 `RefreshToken`。
- Custom SSO 与 OIDC 的授权码 `authorization_code`、授权续接和退出确认 `protocol_transient_state`。
- 登录失败记录 `login_failure_event` 和临时登录限制（Temporary Login Restriction）`login_restriction`。

会话查询直接关联账号，核对启用状态、删除标记和 `access_version`。移除 `iam:subject-access:v1:*` 的 15 秒缓存和六个 Redis ZSET 索引。按 UUID 撤销单个会话，按用户批量撤销时按主键升序锁定目标行，取消 10,000 项捕获上限。令牌验证同时检查所属令牌族，撤销覆盖该族所有代次，取消只保留最近 64 个访问令牌的限制。

## 事务边界

- 用户验证旧密码后主动改密，保留已有会话。管理员重置本人密码或下线本人全部会话时，在同一事务内保留当前管理端根会话，终止其他根会话和全部应用会话。
- 找回密码、管理员重置他人密码、暂停、停用、删除用户和离职，在业务事务内递增 `user.access_version` 并写入 `audit_log`。重新启用账号不会恢复旧会话。管理员撤销会话或解除登录限制也与审计一起提交。移除跨存储的 `afterCommit` 撤销和审计降级逻辑。
- 兑换授权码时，外层事务标记已消费，内层 `SAVEPOINT` 保护令牌签发。所有兑换都在签发前对账号、根会话和应用会话加共享锁，并按 PostgreSQL 时间校验有效期。签发失败时回滚到保存点，外层仍提交消费记录。重放已消费的授权码会撤销它签发的访问令牌和关联的刷新令牌族。
- 兑换事务提交后清除 Redis 客户端认证失败计数。清除失败时，在新事务中撤销本次签发的凭据。Custom SSO 在清除成功后记录独立登录审计，审计失败只记警告。

## 运维与代价

PostgreSQL 承担在线校验和过期记录清理。会话和令牌表为到期时间和关联外键建立索引。启用消费模块的 Worker 按子表优先的顺序，用 `ctid` 和 `FOR UPDATE SKIP LOCKED` 分批删除过期行。请求按有效期判定访问资格，清理延迟不会延长会话。

Redis 保留 BullMQ 文档队列、五类短 TTL 读取缓存（Client 配置、Client 凭据、通用 Client 查找、Subject Facts、动态系统配置）、登录前的临时认证状态和限流计数。

在[维护窗口](../releases/authentication-and-session.md#切换到-postgresql-会话存储)停流排空后直接切换。清理旧 Redis 会话、令牌、协议和登录限制键，不双写、不回读。用户须重新登录。
