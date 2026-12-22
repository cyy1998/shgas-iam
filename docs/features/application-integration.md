# 应用接入

## 应用配置

SSO 密钥轮换后，新旧密钥默认同时有效 24 小时。撤销提交后，新的[客户端认证](../../apps/iam-backend/src/identity/client-snapshot/README.md)立即拒绝已撤销的密钥。管理操作见[后台指南](../guides/admin.md)。

### 应用准入

新授权的准入策略与已签发凭据的有效性分别判断。收紧策略不能代替撤销既有访问。暂时无法读取资料时，应保留重试机会，避免把依赖故障解释为用户不具备资格。

## OIDC、Custom SSO 与企微扫码续接

跨设备登录时，手机确认身份，原浏览器领取结果并继续原协议。多入口部署要保持授权入口、回调与浏览器绑定一致。接入步骤见 [OIDC](../guides/oidc.md) 与 [Custom SSO](../guides/custom-sso.md)，可执行示例见[协议测试](../../apps/iam-backend/test-integration/protocols)。

## 用户信息共享

准入与披露是两次独立判断。应用可以依据某项资料决定准入，却无权取得该字段。资料还可能晚于账号状态发布。排查时要区分授权范围、披露配置和资料版本。

## 退出责任

IAM 负责在线登录关系，接入方还要清理本地状态。应用本地会话与离线凭据的使用方式决定了退出生效的时间。见[单点登录的共同处理](../guides/shared-conventions.md#单点登录的共同处理)。

## 网关配置发布

[网关接入指南](../guides/gateway.md)说明如何预览和发布变更。结果未知时的核对与恢复见[运维手册](../releases/apisix-gateway-release.md)。
