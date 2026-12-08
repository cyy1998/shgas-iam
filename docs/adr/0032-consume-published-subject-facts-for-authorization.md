---
status: accepted
---

# 共享主体投影、消费已发布 Facts 与统一披露自定义属性

Custom SSO 与 OIDC 共享协议中性的 Subject Facts 与裁剪能力，消费同版本 User Document（及 Redis 派生缓存）中的合法已发布事实，不在交付时重算源业务表或等待重建完成。实现边界见[后端架构](../engineering/backend-architecture.md#认证会话与访问控制)与[用户信息共享](../features/application-integration.md#用户信息共享)。

## 已发布 Facts 与在线解耦

- **消费已发布事实**。投影以已发布 User Document 为依据，角色与资料撤权随文档异步发布，重建长期失败时旧合法事实仍可能交付。账号访问按独立的 [Subject Access](0029-check-subject-access-once-per-business-operation.md) 许可判断，缓存时效见 [ADR-0063](0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md)。Facts 缺失或为删除墓碑时拒绝交付。

## 单一 Catalog 与披露边界

- **全局单一有效 Catalog**：服务端仅维护唯一生效的 Subject Claim Catalog，Client 不协商或持久化 Catalog 代际，运行期不做多代混读；接受升级全局协调成本，换取单一投影语义。
- **原授权、当前披露与已签内容分离**：在线 UserInfo 在 Custom SSO 中按 Client 当前披露范围裁剪，在 OIDC 中按原令牌授予 scope 与 Client 当前 `allowedScopes` 的交集裁剪（其中 `iam:custom_attributes` 归入 `profile` scope）；已签 ID Token 内容固定，原 Code/续接沿用原授权绑定，拒绝用旧 Claims Snapshot 冻结在线 UserInfo。

## 目录自定义属性的统一披露与异步生效

- **统一向合格入口披露**：已启用的目录自定义属性向具备 Internal 或 Custom SSO 调用资格的应用统一开放，在 OIDC `/oidc/me` 中需同时命中 `profile` scope 交集，不建设逐应用字段白名单（代价是开启与撤回披露均作用于全部合格调用方）。
- **随目录文档异步发布**：属性值修改与定义启停均通过已发布文档交付，免去每次在线请求回查定义表；代价是停用定义后至下次文档成功发布前仍可能读到旧值。
