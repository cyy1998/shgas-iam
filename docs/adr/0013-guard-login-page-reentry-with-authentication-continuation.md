---
status: accepted
---

# 以认证续接守卫登录页重入并绑定图片验证码操作

## 登录页认证续接守卫

统一登录页仅承接有效 Authentication Continuation。已有有效 `UserSession` 且满足授权请求时直接续接原授权。`forceLogin` 等普通页面查询参数没有重认证或换号权限。

- **协议驱动重认证**。OIDC 和 Custom SSO 接受 `prompt=login` 或要求更新认证时间的 `max_age`。OIDC 还会在已验证的 `id_token_hint` 与当前主体不一致时要求重新登录。已有有效根会话且需要交互时，服务端在续接中记录 `reauthFrom` 并保留 `global_session`。守卫在重认证尚未满足时返回 `decision: "login"` 和 `reauth: true`。`prompt=none` 需要登录时返回 `login_required`。暂态故障时守卫拒绝续接并保留 Cookie。
- **同用户刷新与换号轮换**。认证成功且主体与访问上下文相同时，调用 `session-kernel` 的 `reauthenticateObservedUserSession` 原地刷新 `authTime` 和 `amr`，保留原 `global_session`、固定到期时间和其他 `ClientSession`。换号时创建新 `UserSession`，更新 `global_session` 并尽力撤销旧根会话。
- **短期登录完成证明**。OIDC 守卫允许首次登录或重认证时签发短期 HttpOnly 完成证明。续接在签发 Code 前核对认证是否满足原请求，需完成证明的路径同时校验证明与根会话的绑定。
- **代价**：这是页面加载守卫而非跨标签页原子仲裁，并发登录仍可能产生多个根；账号恢复与可跳过手机绑定不进入此守卫。前端状态机见[SSO 登录守卫](../engineering/frontend-architecture.md#sso-登录守卫)。

## 图片验证码绑定触发操作

Cap 无法启动、求解失败或超时时，SSO 降级至同源图片验证码。因服务端无法可靠验证浏览器侧 Cap 故障，IAM 在风险规则要求人机校验时签发短期领图票据，安全边界完全由服务端票据、取图与答题限流承担，浏览器切换信号仅控制界面。

- **操作绑定与一次消费**：答对后签发的一次性证明绑定原操作与目标（发短信另绑定用途），业务操作仍执行原有认证与限流；图片有效期内允许按频率限制反复作答，图片方式可独立关闭以隔离故障。业务规则见[登录与会话](../features/login-and-session.md#登录与找回密码)。
