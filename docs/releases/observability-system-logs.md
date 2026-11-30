# 日志与排障

系统日志经 Docker stdout/stderr → Alloy → Loki → Grafana，采集带 `shgas-iam.logs.enabled=true` 的容器（Auth API、SSO API、Integration API、Admin API、两类 Worker、Worker dashboard 与 APISIX，前端不采集）；`sourceApp` 与 Docker `shgas-iam.logs.service` 同名，Alloy 将其映射为 Loki `service` 标签。PostgreSQL 业务审计独立存储。

## 日志栈部署

从对应 `.env.prod.example`（或 `.env.dev.example`）准备私有 `docker/.env`。生产在中心主机部署 Loki/Grafana，在每台运行目标容器的主机部署 Alloy：

| 配置项                                                   | 核对内容                                                      |
| -------------------------------------------------------- | ------------------------------------------------------------- |
| `LOKI_IMAGE`、`GRAFANA_IMAGE`、`GRAFANA_ALLOY_IMAGE`     | 固定兼容镜像版本                                              |
| `LOKI_PUSH_URL`、`GRAFANA_LOKI_URL`                      | 推送与查询地址可达；跨主机核对 DNS 与管理网                   |
| `LOKI_HTTP_PUBLISHED_HOST`                               | 默认 loopback 不供远端 Alloy 访问，跨主机改受控可达地址或代理 |
| `IAM_LOG_ENV`、`IAM_LOG_HOST`                            | 环境与稳定主机标签                                            |
| `LOKI_DATA_PATH`、`GRAFANA_DATA_PATH`、`ALLOY_DATA_PATH` | 持久化目录、权限与磁盘容量                                    |

```bash
# 生产：中心主机与采集主机分别启动
docker compose --env-file docker/.env -f docker/compose.prod.observability.yaml up -d loki grafana
docker compose --env-file docker/.env -f docker/compose.prod.observability.yaml up -d alloy
```

> **开发环境差异**：统一用 `docker compose --env-file docker/.env -f docker/compose.dev.yaml --profile observability`（默认 Loki `:3100`、Grafana `:30030`、Alloy `:12345`，Grafana OIDC 默认指向 `http://iam-sso.internal.localhost:30080/oidc/{auth,token,me}` 并经 `host-gateway` 解析，告警为 null webhook）。

**保留期警示**：Loki 保留期当前固定 **30 天（`720h`）**，Compose 未透传 `LOKI_RETENTION_PERIOD`，仅改宿主 `.env` 不会生效；宿主须另配磁盘容量告警。

完成检查：确认 `ps` 稳定、Grafana `iam-loki` 数据源与三个 dashboard 加载正常、按 `{env="<env>", host="<host>"} | json` 查到已知请求新日志，并验证 OIDC 登录与生产告警通知路由。

## Grafana 登录与告警

在 IAM 创建 `grafana` confidential OIDC Client（回调 `${GRAFANA_ROOT_URL}/login/generic_oauth`，scope `openid profile`），读取 SSO Secret 注入 `GRAFANA_OIDC_CLIENT_SECRET`，设 `GRAFANA_OIDC_ENABLED=true`、`GRAFANA_AUTH_ANONYMOUS_ENABLED=false`：

- `GRAFANA_OIDC_{AUTH,TOKEN,USERINFO}_URL` 指向同一 issuer 的 `/auth`、`/token`、`/me`，浏览器与 Grafana 容器须命中同一 Gateway issuer；属性映射固定 `preferred_username` / `name` / `preferred_username`（IAM 不签发 `email` claim）。
- 更新配置后 `--force-recreate grafana`，完成一次真实登录与 UserInfo 核验（失败按[OIDC 双入口配置](authentication-and-session.md#oidc-双入口配置)排查）。Grafana 自主管理权限，Admin 仅提供外链不代理。
- Provisioning 位于 [`docker/observability/grafana/provisioning/`](../../docker/observability/grafana/provisioning/)，内置各 API 错误突增、APISIX 5xx、SSO API `oidc_server_error` 与采集失败规则（Worker 积压另见[周期任务与监控](data-maintenance.md#周期任务与监控)）；生产须替换 contact point 并实测通知。

## 查询错误与关联请求

| Dashboard                                         | 用途                                             |
| ------------------------------------------------- | ------------------------------------------------ |
| `IAM Overview` / `iam-overview`                   | 选时间窗看错误率、4xx/5xx、耗时与活跃服务        |
| `IAM Error Center` / `iam-error-center`           | 按服务、事件与错误码聚合定位异常请求             |
| `IAM Request Drilldown` / `iam-request-drilldown` | 用 `requestId` 或 `traceId` 串联网关与后端时间线 |

- OIDC 事件在 `service=sso-api` 查询：`oidc_server_error` 为服务/依赖故障，`oidc_protocol_error` 为预期协议拒绝。
- Alloy 仅打低基数标签 `env`/`service`/`component`/`level`/`host`（禁用自动 `service_name` 发现）；Grafana deep link 仅传环境、服务、`requestId`/`traceId` 与时间窗，禁放敏感参数。

## Trace 关联检查

当前 Alloy OTLP 使用 debug exporter（无持久化 trace backend），仅核验网关与后端日志关联：确认 manifest 的 `opentelemetry` metadata 已设 `set_ngx_var: true`、APISIX `APISIX_OTEL_COLLECTOR_ENDPOINT` 与 Alloy `otelcol.receiver.otlp` 连通（`ALLOY_OTLP_HTTP_PUBLISHED_PORT`）：

1. 带合法 `traceparent` 经 APISIX 请求受控 IAM API，在 Loki 找到 `gateway.request.completed`（核对 `traceId`/`spanId`/`traceparent`/`requestId`/`statusCode`/`durationMs`/`upstream`）与同请求后端日志。
2. 涉及审计时执行受控动作，核对 `audit_log.request_id` 与 `trace_id` 一致。
3. 不带 `traceparent` 再请求一次，确认 APISIX 自动生成并下传上下文；在 Request Drilldown 查看完整时间线。绕过 APISIX 且无 trace header 的直连请求允许无 `traceId`（后端不随机补造）。

## 采集故障与恢复

| 现象                    | 排查与处置                                                                   |
| ----------------------- | ---------------------------------------------------------------------------- |
| 某主机/service 无新日志 | 核对采集标签、Docker 日志、Alloy 状态、`env`/`host` 筛选与 Loki 推送连通性   |
| Grafana 查不到日志      | 核对时间范围、`iam-loki` 数据源地址与 Loki 状态                              |
| OIDC 登录失败           | 核对同 issuer 三项 URL、容器解析、redirect URI 与 Secret，修正后重建 Grafana |
| 无通知或磁盘告警        | 核对生产 contact point 实测发送；另配宿主磁盘与 Worker 积压告警              |

停止组件仅对目标服务执行 `stop` / `rm -f`（停采期间业务日志仍写 stdout/stderr）。升级失败时停受影响组件、恢复兼容镜像并重建，**保留数据卷，严禁删卷或 `down -v`**；恢复后重跑新日志、Trace、登录与通知检查。
