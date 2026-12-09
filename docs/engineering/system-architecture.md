# 系统架构视图

本文说明 IAM 的逻辑拓扑、请求入口、信任边界、数据权威与恢复责任。内部协作见[后端架构](backend-architecture.md)与[前端架构](frontend-architecture.md)，共享包与数据库见[共享契约与数据库](contracts-and-database.md)。

## 逻辑拓扑

- **入口与网关**：浏览器（`apps/admin`、`apps/sso` 静态资源）与第三方协议客户端经 **APISIX** 访问后端与业务 upstream；APISIX 通过 `forward-auth` 将用户会话鉴权转给 `sso-api`，将应用密钥鉴权转给 `integration-api`。配置调用方直连或经管理网访问 `apps/gateway`（`@iam/gateway-apisix`），后者只读认证 PostgreSQL Client 记录并调用 APISIX Admin API（底层存 etcd）。
- **独立后端进程**。Auth 处理认证与账号自助，SSO 处理 Custom SSO、OIDC 和网关用户鉴权，Integration 处理 M2M、目录与委托，Admin 提供管理 tRPC。Worker 常驻消费并执行周期任务，Ops 单次运行人工维护。六个角色在 `apps/iam-backend` 中装配，各自直连所需的 PostgreSQL 或 Redis，无服务间同步 HTTP RPC。每个 `auth-api` 和 `sso-api` 容器绑定单一 origin（`IAM_AUTH_API_SSO_ORIGIN`、`IAM_SSO_API_SSO_ORIGIN`）。多入口分别运行独立实例，由 APISIX 按 `http_host` 分发。
- **外部出口**：`auth-api` 连接短信网关与企业微信，`integration-api` 按需连接短信网关；外部发送均不可随数据库事务回滚。

### 请求入口与后台任务

路由与 rewrite 由环境 manifest 声明（见[网关手册](../releases/apisix-gateway-release.md)），Gateway 转发规范 API 时去除 `/api/iam`：

| 入口                                                                                                | 处理方              |
| --------------------------------------------------------------------------------------------------- | ------------------- |
| `/portal`、`/iam-admin`                                                                             | SSO、Admin 静态前端 |
| `/api/iam/auth/*`，以及固定的 `/sso/thirdparty/*`、`/sso/third-party/wx`、`/sso/wechat-qr/mobile/*` | Auth API            |
| `/sso/*` 在线协议、`/oidc` 及子路径、`/api/iam/sso/authz`、`/api/iam/sso/user-info`                 | SSO API             |
| `/api/iam/internal/*`、`/api/iam/delegations` 及子路径                                              | Integration API     |
| `/api/iam/rpc/*`                                                                                    | Admin API           |

Admin 的业务入口仅使用 tRPC。容器在本地端口 30001 检查 `/ready`。

- **生产工作区**。四个应用位于 `apps/{iam-backend,gateway,sso,admin}`，三个浏览器契约包位于 `packages/{contracts-core,contracts-auth,contracts-directory}`。部署配置在 `docker/`。
- **禁改目录**。仅在任务明确要求时修改 vendored 静态资源 `apps/sso/public/cap/` 或生成产物。

## 信任边界

- **浏览器与后端**：前端菜单、按钮与 `allowedActions` 只是呈现，每次请求均由后端按当前数据库事实授权（已获授权请求可能在并发撤权后完成）。
- **代理与服务**：每个 `auth-api` 与 `sso-api` 实例在启动配置中固定单一 origin，不从请求 `Host` 或网络入口头推导入口与 OIDC issuer；多入口由 APISIX 按 `http_host` 路由到对应上游。真实客户端 IP 依赖实际代理 CIDR 与网关覆盖（如 `X-Real-IP`、`X-Forwarded-For`），不能轻信未受控转发头。
- **配置调用方与 Gateway**：每次请求凭当前 Client Internal Secret 只读认证 `scope` 对应 Client，调用方不可指定 APISIX 管理地址或 Admin Key；该校验不提供域名配额或完整多租户隔离。
- **IAM 与第三方**：IAM 管理协议关系与在线状态，第三方自行负责本地会话退出与离线 ID Token 处理。

## 数据权威来源与恢复责任

| 数据或状态                              | 权威来源                                     | 恢复责任                                                        |
| --------------------------------------- | -------------------------------------------- | --------------------------------------------------------------- |
| 用户、任职、组织、角色、Client          | PostgreSQL 业务表                            | 业务入口维护源事实                                              |
| User Document / Subject Facts           | PostgreSQL Document、Outbox 与 Rebuild State | Worker 重建发布，Facts 缓存未命中时从已发布文档加载             |
| Organization Document                   | PostgreSQL Outbox、Rebuild State、文档与墓碑 | 独立读模型与 Worker 恢复两阶段工作                              |
| UserSession、ClientSession、登录限制    | Redis 实时状态                               | Session Kernel / Login Restriction；丢失不可从审计重建          |
| Subject Access                          | PostgreSQL 账号状态、删除标记与访问版本      | 账号写入在事务内更新事实，提交后尽力使 Redis 缓存失效           |
| Client Snapshot 与通用 Client 缓存      | PostgreSQL Client 配置与凭据                 | 写入提交后尽力失效，未命中或 Redis 读取故障时回源               |
| 动态系统配置（`system_config_section`） | PostgreSQL 系统配置区段表                    | 写入提交后尽力失效（默认 30 秒 TTL），未命中或 Redis 故障时回源 |
| 重建队列                                | PostgreSQL 持久待处理事实                    | 队列仅负责唤醒，repair 补偿丢失唤醒                             |
| 业务审计                                | PostgreSQL 审计表                            | 各业务入口按审计契约写入                                        |
| 运行日志                                | 应用 stdout/stderr                           | 外部统一监控平台负责采集、存储、展示与告警                      |
| Gateway 配置                            | 调用方 YAML、APISIX/etcd 生效配置            | Gateway 进程内有界补偿；未知或崩溃后人工核验恢复                |

Redis 保存会话、登录限制与限流等短期运行状态。登录态丢失后须重新认证。Subject Access、Client 和 Subject Facts 可在缓存未命中或读取失败时从各自的 PostgreSQL 事实加载。参见 [ADR-0063](../adr/0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md)。

## 一致性边界

| 场景               | 必须理解的边界                                                               | 详细出处                                                                                             |
| ------------------ | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 业务写入与后续传播 | 数据库提交后传播失败不代表回滚，不可自动重放写入                             | [事务与 afterCommit](backend-architecture.md#transactions-与-aftercommit)                            |
| 账号访问           | 单次操作固定许可，后续操作检查账号状态与会话访问版本。账号事实缓存默认 15 秒 | [Subject Access](../../apps/iam-backend/src/identity/subject-access/README.md#单次操作许可)          |
| Client 配置        | 每次获取固定一份快照，旧缓存条目在默认 30 秒 TTL 到期后失效                  | [Client Snapshot](../../apps/iam-backend/src/identity/client-snapshot/README.md#读取与失效)          |
| 资料与授权披露     | 消费已发布事实允许滞后；在线交付按当前配置裁剪                               | [认证、会话与主体投影](backend-architecture.md#认证会话与访问控制)                                   |
| 组织搜索           | 独立按组织异步发布，不在每次查询校验全量覆盖                                 | [组织发布与核验](../../apps/iam-backend/src/documents/core/README.md#organization-search-发布与核验) |
| 会话与协议         | 根期限固定，子关系受根约束；撤销针对精确实例                                 | [Session Kernel](../../apps/iam-backend/src/identity/session-kernel/README.md#会话与可信观察)        |
| Gateway 发布       | 实例内串行、有界补偿、允许短暂部分生效；无跨实例事务或崩溃恢复               | [Gateway README](../../apps/gateway/README.md)                                                       |

## 部署与观测

四份生产 Dockerfile 分别位于四个应用工作区。Auth、SSO API、Integration、Admin API、Worker 和 Ops 共享 `IAM_BACKEND_IMAGE`，各自启动 `dist/<role>/index.js`。

生产 Compose 分为 `data`、`apps`、`gateway` 和一次性 `ops`。前三者共用 `iam-service-prod` project，队列巡检使用 `apps` 中 `ops` profile 的 `worker-dashboard`。参见[部署手册](../releases/deployment.md)。

IAM 后端 API、Worker 与 Ops CLI 将脱敏结构化 JSON 日志写入 stdout/stderr，日志包含 `event`、`sourceApp` 与可用的请求关联字段。后端将 `requestId` 和上游提供的 `traceId` 透传至日志与适用的业务审计，`traceId` 仅在收到有效追踪头时记录。管理后台提供业务审计查询与关联 ID 复制。
