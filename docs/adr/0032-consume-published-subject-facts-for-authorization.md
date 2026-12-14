---
status: accepted
---

# 共享主体投影、消费已发布 Facts 与按声明披露自定义属性

Custom SSO 与 OIDC 共享协议中性的 Subject Facts 与裁剪能力，消费同版本 User Document（及 Redis 派生缓存）中的合法已发布事实，不在交付时重算源业务表或等待重建完成。实现边界见[后端架构](../engineering/backend-architecture.md#认证会话与访问控制)与[用户信息共享](../features/application-integration.md#用户信息共享)。

## 已发布 Facts 与在线解耦

- **消费已发布事实**。投影以已发布 User Document 为依据，角色与资料撤权随文档异步发布，重建长期失败时旧合法事实仍可能交付。账号访问按独立的 [Subject Access](0029-check-subject-access-once-per-business-operation.md) 许可判断。Subject Facts 的缓存时效见 [ADR-0063](0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md)。只请求主体标识符时无需读取 Facts。选取可选声明时，若 Facts 缺失或为删除墓碑，服务拒绝交付。

## 单一 Catalog 与披露边界

- **单一 Catalog**。服务端只使用当前 Subject Claim Catalog。Client 不协商或持久化目录版本。第 4 版将用户自定义属性列为可选声明 `profile:custom_attributes`，所有调用方只通过声明选择投影内容。Custom SSO 响应版本仍为 5。
- **原授权、当前披露与已签内容分离**。在线 UserInfo 读取当前发布的主体事实。Custom SSO 按 Client 当前的 `subjectClaims` 裁剪。OIDC 按已签发 Access Token 的 scope 裁剪。Client 的 `allowedScopes` 在新授权和刷新时生效。已签 ID Token 的内容固定，原 Code 和续接沿用原授权绑定。

## 目录自定义属性的披露与异步生效

- **用户属性单独授权**。Custom SSO 根会话和应用会话均须选取 `profile:custom_attributes`。OIDC UserInfo 须获得 `iam:custom_attributes` scope，`profile` 只授权姓名与用户名。ID Token 和网关鉴权响应始终省略自定义属性。
- **任职属性随任职披露**。`profile:employments` 和 OIDC 的 `iam:employments` 各自包含直属组织、岗位与责任目标组织的已发布属性。这样应用可在不取得用户属性的情况下读取完整任职。角色投影不含这些属性。
- **按对象披露**。选中的对象包含其全部已发布属性，不设逐应用字段白名单。Internal API 仍按自身的字段选择规则交付。属性值修改与定义启停均随目录文档异步生效。停用定义后，至下次文档成功发布前仍可能读到旧值。
- **升级已有 Client**。为保留原有配置的披露能力，迁移向非 `iam` 的 Custom SSO Client 追加用户属性声明，保持 `iam` 的选择不变。原先允许 `profile` 的 OIDC Client 增加用户属性 scope。应用需显式请求并重新授权，既有授权范围不扩大。
