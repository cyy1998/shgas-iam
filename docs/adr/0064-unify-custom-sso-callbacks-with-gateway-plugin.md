---
status: accepted
---

# 统一 Custom SSO 兑换并由网关承接浏览器回调

取代 [ADR-0038](0038-derive-managed-sso-callback-from-redirect-origin.md)。所有 Custom SSO 应用都使用 SSO Secret 通过 `POST /sso/token` 兑换一次性 Code。IAM 移除 `GET /sso/callback` 与 `callbackType`。

## 决策

- 管理员在 `callbackEndpoints` 登记完整回调地址。授权可显式选择已登记的 `callbackUrl`，也可由唯一地址或与落地地址同 origin 的唯一候选确定。IAM 将所选回调、落地地址及可选的 `state` 绑定到 Code。兑换时核对当前登记与原落地地址，成功响应在授权提供 `state` 时返回 `data.state`。
- 应用可以由后端接收 Code，也可以使用 APISIX 的 `iam-sso-callback` 插件作为面向浏览器的后端（BFF）。插件代应用持有 Secret 并兑换 Code，在回调域写入 host-only HttpOnly Cookie，再重定向到落地地址。插件移除原落地地址的 `state`，仅用认证后的 `data.state` 写入新值。开启 `append_token_query` 时，插件也以 `data.sid` 写入 `token`，替换已有同名参数。
- 保留 `iam-sso-callback` 插件名及默认 `mode: callback`，既有回调 manifest 可直接使用且默认不写 Refresh Token Cookie。应用可添加 `mode: login` 和 `mode: refresh` 终止路由。`login` 与 `callback` 可共同启用 S256 PKCE，verifier 按授权事务存于短期 HttpOnly Cookie。启用在线刷新时，回调须显式开启 `refresh_token_cookie` 并配置非根路径的 `refresh_cookie_path`，刷新路由根据 IAM 返回的新凭据轮换两个 Cookie，并向浏览器返回期限。
- Gateway 发布时，回调和刷新模式的 `iam-sso-callback.client_secret` 仅接受由请求变量解析的 `${VAR}` 引用。插件调用兑换和刷新端点时将 `X-Real-IP` 和 `X-Forwarded-For` 都设为 `ngx.var.remote_addr`。

## 取舍

- **统一兑换的失败语义**。重放 Code 时只尝试撤销该 Code 签发的 Token。兑换失败仅在 Token 补偿结果未知时尝试撤销原应用会话。结果未知时重新发起授权。见 [ADR-0035](0035-unify-user-and-client-session-lifecycles.md#一次消费失败撤销与直接-token-定位)。
- **显式登记每个入口**。接入方须维护每个回调的完整地址和对应路由。通配落地规则可以保留，回调地址须逐一登记。
- **联动轮换凭据**。应用后端与网关路由使用 Client 当前的 SSO Secret。轮换无双值宽限期，须更新该应用所有兑换和刷新调用方。

接入步骤见 [Custom SSO 指南](../guides/custom-sso.md)和[网关管理](../releases/apisix-gateway-release.md#iam-路由与代理配置)。
