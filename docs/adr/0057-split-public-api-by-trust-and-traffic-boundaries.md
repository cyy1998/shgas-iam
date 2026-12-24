---
status: accepted
---

# 按信任边界与流量模型拆分公共 API 运行时

终端认证、协议与网关鉴权、目录查询具有不同的流量和凭据要求。独立运行 Auth API、SSO API 与 Integration API，可以分别控制 bcrypt、协议热路径和 JSONB 查询的资源预算，也可将签名私钥和外部服务凭据限制在需要它们的进程。

## 进程、凭据与连接池

- `auth`（30000）负责登录、企微扫码、短信及账号自助。其 OIDC 登录续接只使用 `protocols/oidc/auth.ts` 的窄接口。OIDC 签名私钥由 `sso` 持有。登录续接的浏览器绑定 Cookie 使用 `Path=/`，桌面入口通过 `GET /api/iam/auth/capabilities` 发现 `wechatQrEnabled`。
- `sso`（30002）负责 OIDC、Custom SSO 和网关用户鉴权。协议实现在后端内部独立维护。内外网各自运行独立的 `auth` 和 `sso` 实例，每个实例绑定单一 origin。
- `integration`（30005）负责应用密钥鉴权、目录查询、委托与三个历史内部写接口。目录查询与委托解析使用专用查询池和语句超时。个人委托仅接受 `Client: iam` 根会话。
- `admin`（30001）通过 `/api/iam/rpc/*` 提供管理 tRPC，单独暴露 `/ready` 探针。Worker 消费后台任务，Ops 从独立入口执行一次性维护，Gateway 独立读库认证配置发布者并调用 APISIX Admin API。
- 各进程只注入本角色所需的配置与秘密，各自管理连接池与资源生命周期。业务进程直接使用 PostgreSQL 和 Redis，无服务间同步 HTTP RPC。SSO 的业务读与审计追加由代码约束，Gateway 使用专用 PostgreSQL 只读账号。

## 代码与构建

`apps/iam-backend` 统一装配六个后端角色。共享领域逻辑、持久化与协议实现归各自模块。每个角色从 `src/entry/<role>.ts` 单独运行 `bun build --metafile`，输出 `dist/<role>/index.js`。入口可达性守卫检查各角色的构建输入与外部导入。六个后端入口随同一镜像发布，部署仍按角色选择入口。Gateway 保持独立工作区和镜像。

APISIX 保留 `/oidc/*`、`/sso/*`、`/api/iam/internal/*` 的稳定契约，并为 `/api/iam/public/user-info`、`/api/iam/auth/authz` 与 `/api/iam/auth/internal-authz` 提供重写别名。服务入口和实现边界见[系统架构](../engineering/system-architecture.md)与[后端架构](../engineering/backend-architecture.md)。
