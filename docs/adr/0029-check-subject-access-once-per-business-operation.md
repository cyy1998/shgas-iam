---
status: accepted
---

# 每次业务操作只取得一次 Subject Access 许可

每次独立业务操作在取得可信主体后获取一次 Subject Access Permission。该许可绑定主体与本次活跃操作，由操作内各分支和主体投影共享。实现见 [Subject Access README](../../apps/iam-backend/src/identity/subject-access/README.md)。

## 理由与代价

- **固定操作内观察**。登录时读取 PostgreSQL 账号状态与访问版本。使用已有会话时复用会话查询已核对的账号事实。已获许可的在途操作可完成，新操作重新检查。详见 [ADR-0066](0066-store-sessions-tokens-and-login-restrictions-in-postgres.md)。
- **绑定主体与会话版本**。操作许可绑定可信主体与活跃操作。会话上下文中的访问版本必须与账号事实匹配。缺失、停用、主体不匹配或过期版本拒绝访问，数据库读取失败报告暂态错误。
- **重新启用**。重新启用后按当前账号状态接受新登录，旧版本会话仍失效。原 Redis 屏障与发布协调已由 [ADR-0063](0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md) 取代。
