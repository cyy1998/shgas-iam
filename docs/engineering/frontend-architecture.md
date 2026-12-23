# 前端架构

## 模块边界

[依赖检查](../../scripts/architecture-guard.ts)覆盖 Admin 与 SSO 的模块关系。页面负责协调用户意图与恢复流程，服务端按当前事实判断权限。按钮可见性只反映上次读取到的能力。

`app/` 装配页面和功能模块，`pages/` 与 `features/` 不反向导入 `app/`。页面之间不跨目录引用。共享业务规则放在 `domain/`，工作区内只依赖领域代码、常量和类型。由调用方传入浏览器状态与网络操作，领域单测无需 React、DOM 或真实请求。

`pnpm check:architecture` 检查分层依赖、文件环和模块环，再运行[守卫回归测试](../../scripts/__tests__/architecture-guard.test.ts)。类型导入和再导出也计入依赖图。

## 权限与失败恢复

下线请求只提交用户 ID、根会话 UUID 或应用会话 UUID 之一。响应丢失时刷新列表，让管理员核对后决定是否再次操作。自动重发按用户下线的请求可能误伤新登录。见[管理端写入恢复](backend-architecture.md#admin-写入结果与失败恢复)。

### SSO 登录守卫

续接目标、浏览器绑定与重新认证意图由服务端共同确认。入口参数只能标识待恢复的流程。暂时无法确认时，保留用户重试的机会，避免把服务故障当作退出登录。背景见 [ADR-0013](../adr/0013-guard-login-page-reentry-with-authentication-continuation.md)。

密码和短信登录成功后，登录页按响应中的 `nextStep` 操作。未绑定手机号的用户通过密码认证后，服务端返回 `suggest_mobile_binding`，用户可以绑定手机号或跳过。已绑定手机号的密码登录和短信登录均返回 `continue`，直接续接原应用。

补绑提示只属于当前登录请求。刷新页面时，守卫按已有会话和原授权要求重新判断能否续接。切换到新的授权请求时，登录页丢弃旧提示。见[两种协议的重入测试](../../e2e/system/specs/container/login-reentry.spec.ts)。
