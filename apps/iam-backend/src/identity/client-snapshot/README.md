# Client Snapshot

## 读取与失效

协议配置使用 Redis 短期缓存。提交后删除缓存仍可能遇到在途读取回填旧值。

每次 SSO 客户端认证都直接读取 PostgreSQL 中未撤销的密钥摘要。轮换后，旧密钥在重叠期内仍有效。撤销提交后，新认证立即拒绝已撤销的密钥。已通过认证的请求可以继续完成。旧密钥最近调用时间最多每分钟更新一次，写入失败不影响认证。

通用 Client 查找与协议快照缓存的缺失语义不同。见[缓存测试](../../../test-integration/identity/client-snapshot)和[一致性取舍](../../../../../docs/adr/0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md)。
