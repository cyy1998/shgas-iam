---
status: accepted
---

# 由发起扫码的浏览器完成企业微信登录并支持多身份绑定

仅能访问内网的员工电脑无法直接加载企业微信公网网页登录组件，而公网桌面浏览器同样可复用同一跨设备扫码体验。选择由手机经公网 HTTPS 手机回调入口完成企业微信网页授权与确认，再由发起扫码的原桌面浏览器一次性领取结果建立 `UserSession` 并续接原授权。业务流程见[企业微信跨设备扫码登录](../features/login-and-session.md#企业微信跨设备扫码登录)，跨服务续接契约见[后端架构](../engineering/backend-architecture.md#custom-ssooidc-与企微扫码续接)。

## 跨设备权威与边界取舍

- **桌面出码与手机回调正交装配**：`auth-api` 不再将桌面出码限制在特定内网入口，而是拆分为两项独立配置能力。配置 `IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN`（公网 `https:` origin）即挂载 `/api/iam/auth/wechat-qr*` 并在 `GET /api/iam/auth/capabilities` 报告 `wechatQrEnabled: true`；同时配置 `IAM_AUTH_API_WECHAT_QR_AGENT_ID` 与 `IAM_AUTH_API_WECHAT_QR_CALLBACK_URL`（`https:` 且固定路径 `/sso/wechat-qr/mobile/callback`，hostname 匹配本实例 `IAM_AUTH_API_SSO_ORIGIN`）即挂载 `/sso/wechat-qr/mobile/*`。两项能力按实例自由组合：纯内网桌面实例只开桌面出码并指向独立公网手机回调实例，公网实例可同时开启两项在同一域名下承接桌面出码与手机回调。
- **跨设备解耦的代价**：桌面实例与手机回调实例共享 Redis 保存短时扫码请求，由 Redis 原子裁决首次确认/取消、到期与一次性浏览器领取，SSE 仅作状态推送（重连回读当前状态）；代价是需维护跨设备请求、浏览器绑定与公网 HTTPS 回调隔离，换取内网终端免公网出口以及跨域、同域拓扑统一。
- **首次绑定显式验主**：未绑定身份须在发起扫码的电脑上凭既有 IAM 账号密码或已登记手机短信验证归属，拒绝按手机号自动匹配或扫码开户；一旦绑定写入数据库，即使后续准入被拒或扫码超时也保留绑定。

## 统一扫码多身份绑定与旧接口兼容

- **单流程 1+N 绑定模型**：同一扫码入口按企微回调返回结果识别本企业 `userid` 与外部 `openid`，以 `(CorpID, idType, idValue)` 唯一标识身份。每个 IAM 用户可同时绑定 **1 条**本企业成员身份与 **多条**外部身份，每个企微身份同时仅归 1 个未删除账号（停用保留占用、软删除释放）。若外部用户加入本企业后企微改返 `userid`，须按新身份重验绑定，原 `openid` 保留。
- **兼容 `/sso/third-party/wx` 与 `wxId`**：存量与新增的本企业 `userid` 绑定同步映射到用户 `wxId`，解绑时同步清除，保证既有 `/sso/third-party/wx` 接入方无缝识别最新本企业绑定；`wxId` 退出普通档案编辑，仅由完整管理员逐条解绑（解绑只影响后续查找，不中断手机已确认且仍有效的扫码请求）。手机号与本企业 `wxId` 分别对未删除账号保持数据库唯一约束。
