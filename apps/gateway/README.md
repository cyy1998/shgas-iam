# APISIX 网关配置 API

`@iam/gateway-apisix` 是独立的 Bun + Hono 无状态配置发布服务（默认端口 `30004`，`GET /health` 仅检查 HTTP 进程）。调用方保管 YAML，服务按请求只读认证 PostgreSQL Client 凭据、计算差异并调用 APISIX Admin API，仅在当次请求内保留补偿前态。

## 启动

按 [.env.example](.env.example) 准备 `apps/gateway/.env`，设置目标环境 `IAM_GATEWAY_ENV`、专用只读 PG 连接与 APISIX Admin 凭据，运行 `pnpm --filter @iam/gateway-apisix dev`（或 `start`）。

## 故障恢复

同一实例的正式发布和补偿串行执行。`/diff` 随时可读，试运行可以并发，正式发布期间新试运行返回 `409 GATEWAY_BUSY`。所有权或流量冲突会在写入前拒绝发布。

写入结果未知或补偿失败时，仅当前 scope 被阻断。核验并修复 APISIX 后，从该 scope 的 `/diff` 或试运行读取 `recoveryToken`，随正式发布提交。恢复成功即解除阻断，无需重启。

设计取舍见 [ADR-0044](../../docs/adr/0044-publish-gateway-configurations-through-a-stateless-api.md)，首次配置与恢复见[网关运维手册](../../docs/releases/apisix-gateway-release.md)，最小调用见[网关接入](../../docs/guides/gateway.md#第一次校验)。
