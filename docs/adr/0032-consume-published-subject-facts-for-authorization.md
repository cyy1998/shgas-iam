---
status: accepted
---

# 共享主体投影、消费已发布 Facts 与统一披露自定义属性

Custom SSO 与 OIDC 共享协议中性的 Subject Facts 与裁剪能力，消费同版本 User Document（及 Redis 派生缓存）中的合法已发布事实，不在交付时重算源业务表或等待重建完成。实现边界见[后端架构](../engineering/backend-architecture.md#认证会话与访问控制)与[用户信息共享](../features/application-integration.md#用户信息共享)。

## 已发布 Facts 与在线解耦

- **拒绝回退源表与实时屏障分离**：不直接共享完整 User DTO，不在投影失败时回退实时聚合，避免让后台重建进度成为每次资料读取的前置阻塞。代价是角色与资料撤权无固定传播上限，重建长期失败时旧合法事实仍可能持续交付；账号停用/删除由独立实时的 [Subject Access](0029-check-subject-access-once-per-business-operation.md) 屏障保护，二者绝不混用。Facts 缺失或命中删除墓碑时必须失败，不得剥离必要声明伪装成功。

## 单一 Catalog 与披露边界

- **全局单一有效 Catalog**：服务端仅维护唯一生效的 Subject Claim Catalog，Client 不协商或持久化 Catalog 代际，运行期不做多代混读；接受升级全局协调成本，换取单一投影语义。
- **原授权、当前披露与已签内容分离**：在线 UserInfo 按 Client 当前披露范围裁剪（旧有效 Token 可获得新增字段），已签 ID Token 内容固定，原 Code/续接沿用原授权绑定，拒绝用旧 Claims Snapshot 冻结在线 UserInfo。

## 目录自定义属性的统一披露与异步生效

- **统一向合格入口披露**：已启用的目录自定义属性向所有具备 Internal 或应用侧 SSO 入口调用资格的应用统一开放，不建设逐应用字段白名单（代价是开启与撤回披露均作用于全部合格调用方）。
- **随目录文档异步发布**：属性值修改与定义启停均通过已发布文档交付，免去每次在线请求回查定义表；代价是停用定义后至下次文档成功发布前仍可能读到旧值。
