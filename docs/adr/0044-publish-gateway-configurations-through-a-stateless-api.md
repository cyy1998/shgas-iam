---
status: accepted
---

# 通过独立无状态 API 发布网关配置

网关配置发布由独立无状态服务 `apps/gateway/`（`@iam/gateway-apisix`）通过 HTTP API 承担，退役本地直连发布 CLI；调用方保管源 YAML，服务不引入期望配置数据库、历史版本或后台协调任务。接入与运维见[网关接入](../guides/gateway.md)与[网关管理](../releases/apisix-gateway-release.md)。

## 决策与取舍

- **无状态同步发布与独立监听**：沿用 YAML 表达与按资源调 APISIX Admin API 的模式，以独立端口允许在 IAM 网关路由尚未建立前完成首次配置；选择同步直发而非持久化期望状态与后台控制循环，控制初期范围，代价是重启无法恢复前态或历史结果。
- **复用 Internal API Client Secret 认证**：每请求只读查询 PostgreSQL 当前 Client 记录校验未删除、Enable 与 Internal Secret（不读缓存、不用 SSO Secret），避免依赖尚未发布的 IAM HTTP 路由或新增凭据副本；前提是公开 Client 状态接口已收紧绝不暴露凭据。该认证不提供域名配额或完整多租户隔离。
- 每个实例绑定 `IAM_GATEWAY_ENV`，认证后才校验环境。`<env>:iam` 负责共享插件元数据、跨 Client SSO 回调与 IAM 日志策略。完整读取 APISIX 清单后，独立跳过与当前 scope 无关的坏记录，对外部路由和证书检查流量冲突。该检查只覆盖[约定的匹配条件](../guides/gateway.md)，无法替代域名分配或完整的 APISIX 路由求值。
- 对同一 APISIX 集群，实例内的正式发布从读取清单到完成写入或补偿共享一把锁。调用方断连不取消发布。失败只在原预算内同步补偿一次，期间可能部分生效。`/diff` 不占锁，试运行只在开始时检查写锁。多实例之间没有分布式锁。
- 结果未知或补偿失败时，进程按 scope 保存阻断原因和恢复令牌，其他 scope 可继续发布。已认证的调用方能从预览取回令牌。令牌要求调用方显式发起恢复，无法证明人工核验已完成。恢复成功后令牌失效，再次出现未知结果或补偿失败则轮换。进程退出会丢失阻断记录，仍须核验 APISIX 现场。
