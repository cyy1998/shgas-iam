---
status: superseded
superseded-by: ADR-0064
---

# 显式选择回调类型并从落地 origin 推导托管回调

> 已由 [ADR-0064](0064-unify-custom-sso-callbacks-with-gateway-plugin.md) 取代。以下保留原决策。

Custom SSO 由管理员显式选择 `managed` 或 `business`，绝不按 URL 路径猜测类型：`managed` 从首次已接受 `redirectUrl` 的 origin 推导固定 `/sso/callback`（禁止配置独立 `callbackEndpoint`）；`business` 使用显式登记的完整 `callbackEndpoint`（即使路径名为 `/sso/callback` 仍属 `business`）。

## 理由与代价

- **显式模式与免维护第二份白名单**：按路径自动分类会混淆不同信任边界，允许 `managed` 任意固定地址又会使业务落地与代理入口脱节。从已接受的落地 origin 推导托管回调省去了第二份 managed origin 白名单，代价是管理员须确保该 origin 下正确部署了指向 IAM 的 `/sso/callback` 代理。
- **模式一致性与防绕过**：续接与 Code 沿用首次接受的规范化落地 URI、回调与可选 `state`（不因普通允许列表编辑重审，也不为省略的 V1 `state` 补默认值），但当前 `callbackType` 必须仍与原流程一致，防止把 `business` Code 转投托管入口绕过 Secret 认证。
- **代理信任边界**：固定回调仅表达授权绑定，IAM 不通过请求 `Host` 重新推导或核验实际公网 origin；托管回调凭 Code 绑定验证原会话与用途（不依赖请求 Host、根 Cookie 或内部读 Secret），host-only Cookie 不自动跨域同步。托管与业务失败作用见 [ADR-0035](0035-unify-user-and-client-session-lifecycles.md#一次消费失败撤销与直接-token-定位)。
