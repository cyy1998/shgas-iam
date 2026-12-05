# Client Snapshot

Client Snapshot 从 PostgreSQL 读取应用配置和凭据，并使用 Redis 缓存读取结果。每次获取固定本次操作使用的快照。参见 [ADR-0063](../../../../../docs/adr/0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md)。

## 读取与失效

- 普通配置包含 Client 状态、协议配置和准入策略。普通 DTO 不含 Secret。
- 凭据由 `/credentials` 读取和认证。认证成功只返回客户端身份和凭据版本。
- `/composition` 装配配置 reader、凭据 reader 和 Gate。各应用注入 [PostgreSQL adapter](../../platform/db/client-snapshot.ts)。
- 配置与凭据分别使用 `client-cache:v1:client:<clientCode>` 和 `client-cache:v1:credential:<clientCode>`。存在和缺失结果默认缓存 30 秒。缓存缺失、损坏或 Redis 读取失败时查询 PostgreSQL。
- Admin 在提交后尽力删除两个键。删除失败或在途读取回填旧值时，旧值在 TTL 到期后失效。已取得 Snapshot 的请求可继续使用其读取结果。

## 通用 Client 缓存

`/generic-cache` 供 Internal API 按 Client Code 或 Secret 查找。仅缓存查找成功的记录，并同时回填 `client-cache:v1:code:*` 和 `client-cache:v1:secret:*`，默认缓存 30 秒。未命中、记录无效或 Redis 读取失败时查询 PostgreSQL。Admin 提交后尽力删除受影响的别名，轮换时包括新旧 Secret 的键。
