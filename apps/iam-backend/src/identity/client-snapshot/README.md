# Client Snapshot

## 读取与失效

协议配置与凭据分别读取。提交后删除缓存仍可能遇到在途读取回填旧值，轮换凭据时要给使用旧快照的请求留出收尾窗口。通用 Client 查找与协议快照缓存的缺失语义不同。见[缓存测试](../../../test-integration/identity/client-snapshot)和[一致性取舍](../../../../../docs/adr/0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md)。
