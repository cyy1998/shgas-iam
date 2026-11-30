# APISIX 网关配置 API

`@iam/gateway-apisix` 是独立的 Bun + Hono 无状态配置发布服务（默认端口 `30004`，`GET /health` 仅检查 HTTP 进程）。调用方保管 YAML，服务按请求只读认证 PostgreSQL Client 凭据、计算差异并调用 APISIX Admin API，仅在当次请求内保留补偿前态。

## 启动与代码入口

按 [.env.example](.env.example) 准备 `apps/gateway/.env`（专用只读 PG 连接与 APISIX Admin 凭据），运行 `pnpm --filter @iam/gateway-apisix dev`（或 `start`）。

- 入口与装配：[main.ts](src/main.ts)、[runtime.ts](src/runtime.ts)、[composition](src/composition/index.ts)、[HTTP 路由](src/http/app.ts)
- 校验、规划与发布：[manifest.ts](src/manifest.ts)、[validators](src/validators/index.ts)、[planner.ts](src/planner.ts)、[gateway-publication.ts](src/services/gateway/gateway-publication.ts)、[APISIX adapter](src/apisix-admin-client.ts)

## 故障边界与验证

每实例同时仅允许一个 `/apply`（含 dry-run）；失败在原预算内同步补偿，结果未知或补偿失败将阻断该实例后续发布直到人工核验后重启；关闭时等待在途请求。设计取舍见 [ADR-0044](../../docs/adr/0044-publish-gateway-configurations-through-a-stateless-api.md)，首次配置与恢复见[网关运维手册](../../docs/releases/apisix-gateway-release.md)，最小调用见[网关接入](../../docs/guides/gateway.md#第一次校验)。

```bash
pnpm --filter @iam/gateway-apisix test:unit && pnpm --filter @iam/gateway-apisix typecheck
pnpm test:infra:up && pnpm test:integration --workspace apps/gateway
```
