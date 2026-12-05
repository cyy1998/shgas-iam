# Subject Access

## 单次操作许可

每次操作按可信主体读取一次账号状态与访问版本。Redis 命中时复用缓存记录，回源时查询 PostgreSQL。操作内各分支共享许可，下一次操作重新检查。已获许可的在途操作可继续完成。

登录签发的会话上下文保存 `version`、`subjectIdentifier` 和 `accessVersion`。会话请求同时核对主体、账号状态及访问版本。缺失、旧格式或不匹配的上下文按失效会话处理，PostgreSQL 读取故障返回暂态错误。
[HTTP adapter](../../platform/http/http/subject-access.ts)

Admin、Auth、SSO 与 Integration 通过 [`createSubjectAccessSessionStack`](index.ts) 装配账号访问存储、[Session Kernel](../session-kernel/README.md)、操作许可与会话撤销。协议中性的 IAM 根会话服务也由同一 Named Interface 导出。

## 账号生命周期

停用、暂停、删除、离职及全量会话撤销的密码重置在业务事务内递增 `user.access_version`。事务提交后尽力删除 `iam:subject-access:v1:<subjectIdentifier>` 并撤销会话。保留当前会话的管理员密码重置继续显式撤销其他会话。

## 缓存与重新启用

缓存条目默认有效 15 秒。缓存缺失、损坏或 Redis 读取失败时从 PostgreSQL 回源。删除缓存失败或并发回填旧值时，Redis 条目会到期。重新启用提交后立即尝试删除缓存，已有旧版本会话仍然失效。
[许可测试](../../../test-integration/identity/subject-access/subject-access/subject-access-operation-kernel.integration.test.ts)
