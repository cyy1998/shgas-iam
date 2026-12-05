# Client Snapshot

Client Snapshot 从 PostgreSQL 读取应用配置和凭据，并使用 Redis 缓存读取结果。每次获取固定本次操作使用的快照。参见 [ADR-0063](../../../../../docs/adr/0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md)。

## 读取与失效

- 普通配置包含 Client 状态、协议配置和准入策略。普通 DTO 不含 Secret。
- 运行入口通过 [`@backend/identity/client-snapshot`](index.ts) 使用配置、凭据与缓存能力。`createClientSecretAuthenticator` 使用快照中的凭据 reader，认证成功只返回客户端身份和凭据版本。
- `createClientSnapshotRuntime` 装配配置 reader、凭据 reader 和失效操作，并在内部绑定 [PostgreSQL adapter](internal/postgres.ts)。
- 配置与凭据分别使用 `client-cache:v1:client:<clientCode>` 和 `client-cache:v1:credential:<clientCode>`。存在和缺失结果默认缓存 30 秒。缓存缺失、损坏或 Redis 读取失败时查询 PostgreSQL。
- `createClientCacheInvalidationRuntime` 提供配置、凭据和通用 Client 缓存的失效操作。Admin 在提交后尽力删除配置与凭据的两个键。删除失败或在途读取回填旧值时，旧值在 TTL 到期后失效。已取得 Snapshot 的请求可继续使用其读取结果。

## 通用 Client 缓存

`createGenericClientRuntime` 装配通用 Client 缓存，供 Internal API 按 Client Code 或 Secret 查找。仅缓存查找成功的记录，并同时回填 `client-cache:v1:code:*` 和 `client-cache:v1:secret:*`，默认缓存 30 秒。未命中、记录无效或 Redis 读取失败时查询 PostgreSQL。Admin 提交后尽力删除受影响的别名，轮换时包括新旧 Secret 的键。
