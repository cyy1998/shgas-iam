# 系统架构视图

## 逻辑拓扑

浏览器与协议客户端经 APISIX 到达独立运行的后端角色。配置发布服务控制路由，Worker 异步发布目录事实，Ops 执行一次性维护。入口与改写以[网关发布手册](../releases/apisix-gateway-release.md)所指的环境清单为准。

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
| 会话、令牌、授权码与协议临时状态        | PostgreSQL 会话与协议表                      | 业务请求校验有效期和撤销状态，Worker 清理过期行                 |
| 登录失败与临时登录限制                  | PostgreSQL 登录失败与限制表                  | 登录时检查，管理员可解除，Worker 清理过期行                     |
| Subject Access                          | PostgreSQL 账号状态、删除标记与访问版本      | 登录时查询，已有会话在解析时关联账号核验                        |
| SSO 客户端密钥                          | PostgreSQL `client_sso_secret`               | 每次认证直接读取摘要，撤销提交后对新认证立即生效                |
| Client Snapshot 与通用 Client 缓存      | PostgreSQL Client 配置与 Internal API 凭据   | 写入提交后尽力失效，未命中或 Redis 读取故障时回源               |
| 动态系统配置（`system_config_section`） | PostgreSQL 系统配置区段表                    | 写入提交后尽力失效（默认 30 秒 TTL），未命中或 Redis 故障时回源 |
| 重建队列                                | PostgreSQL 持久待处理事实                    | 队列仅负责唤醒，repair 补偿丢失唤醒                             |
| 业务审计                                | PostgreSQL 审计表                            | 各业务入口按审计契约写入                                        |
| 运行日志                                | 应用 stdout/stderr                           | 外部统一监控平台负责采集、存储、展示与告警                      |
| Gateway 配置                            | 调用方 YAML、APISIX/etcd 生效配置            | Gateway 进程内有界补偿；未知或崩溃后人工核验恢复                |

Redis 承载 BullMQ 文档队列、短 TTL 读取缓存、登录前的临时认证状态和限流。缓存未命中或读取失败时从 PostgreSQL 加载。参见 [ADR-0063](../adr/0063-simplify-pg-redis-consistency-to-versioned-ttl-caches.md) 和 [ADR-0066](../adr/0066-store-sessions-tokens-and-login-restrictions-in-postgres.md)。

## 部署与观测

四份生产 Dockerfile 分别位于四个应用工作区。Auth、SSO API、Integration、Admin API、Worker 和 Ops 共享 `IAM_BACKEND_IMAGE`，各自启动 `dist/<role>/index.js`。

生产 Compose 分为 `data`、`apps`、`gateway` 和一次性 `ops`。前三者共用 `iam-service-prod` project，队列巡检使用 `apps` 中 `ops` profile 的 `worker-dashboard`。参见[部署手册](../releases/deployment.md)。

IAM 后端 API、Worker 与 Ops CLI 将脱敏结构化 JSON 日志写入 stdout/stderr，日志包含 `event`、`sourceApp` 与可用的请求关联字段。后端将 `requestId` 和上游提供的 `traceId` 透传至日志与适用的业务审计，`traceId` 仅在收到有效追踪头时记录。管理后台提供业务审计查询与关联 ID 复制。
