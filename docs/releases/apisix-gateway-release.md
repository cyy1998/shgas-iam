# 网关管理

用于首次配置网关、维护 IAM 路由、通过 HTTP 发布配置、检查数据面与故障恢复。操作前阅读[运维通用约定](ops-conventions.md)，确认目标环境、scope 与受控管理网访问权限。

## 服务与首次配置

Gateway API 使用 `IAM_GATEWAY_IMAGE`，由 `apps/gateway/Dockerfile` 构建。目标 IAM 后端服务使用 `IAM_BACKEND_IMAGE` 中各自的角色入口。

1. **环境配置**：生产网关 Compose 要求 `APISIX_CONFIG_PATH` 指向宿主机上已存在的 APISIX 配置文件。建议填绝对路径。发布方另行保管环境 manifest 与请求变量，可放在未入库的 `tmp/gateway-config/apisix/`。
2. **管理面默认仅供本机访问**。首次发布时直连 Gateway API，默认地址为 `127.0.0.1:30004`。
   - 测试和生产环境的 APISIX Admin API 默认映射到 `127.0.0.1:9180`。在 `docker/.env` 中用 `APISIX_ADMIN_PUBLISHED_HOST` 和 `APISIX_ADMIN_PUBLISHED_PORT` 分别设置宿主机绑定地址和端口。容器内端口仍为 `9180`。
   - 需要远程访问时，只绑定管理网 IP。生产环境须启用 `admin_api_version: v3`，并确保 `APISIX_ADMIN_ALLOW_CIDR` 包含 Gateway 的实际源地址。
3. **服务配置与凭据**：准备启用、未删除的 `iam` Client 及其 Internal API Secret 用于发布 `prod:iam`，并按下表配置 Gateway API；核验 `GET /health` 返回 200 后按[发布配置](#发布配置)先试运行：

| 配置项                                                         | 运维要求                                                                                                                                      |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `IAM_GATEWAY_ENV`                                              | 必填。与发布 scope 的环境段一致，例如生产环境用 `prod`。                                                                                      |
| `IAM_GATEWAY_DATABASE_URL`                                     | 专用只读账号，仅授库 `CONNECT`、schema `USAGE` 与 `public.client` 列级 `SELECT (client_code, client_secret, status, is_delete)`               |
| `IAM_GATEWAY_APISIX_ADMIN_URL`、`IAM_GATEWAY_APISIX_ADMIN_KEY` | 从 Gateway 可达的 Admin API 地址（不含凭据/query/fragment）与 Admin Key（生产由 `APISIX_ADMIN_KEY` 注入）                                     |
| 执行 / 单次请求 / 关闭超时                                     | 单次请求不超过执行预算，关闭超时须大于执行预算且受 Compose 停止宽限约束。变量及默认值见 [Gateway env](../../apps/gateway/src/platform/env.ts) |

## IAM 路由与代理配置

随目标环境的 manifest 准备发布变量。各入口 Host 须含实际端口；多入口（如内网与公网）部署为每个入口配置独立的 Auth API 与 SSO API 上游并按 `http_host` 分发。

- **按 Host 路由与安全脱敏**：APISIX 按已配置 `http_host` 将请求路由到该入口对应的 Auth API、SSO API 上游，不注入网络入口头；手机扫码回调路由（`/sso/wechat-qr/mobile/*`）仅匹配公网 HTTPS Host。APISIX 访问日志须省略 query 与扫码句柄，脱敏规则同时覆盖原始与 rewrite 后路径。
- **可选追踪**：若启用 OTel，在环境配置中指定外部统一监控平台提供的可达 OTLP 接收端，并对扫码与第三方回调关闭采样。更新已有网关时同步核对挂载配置与已发布的 manifest。
- **共享插件继承**：更新已有 scope 时保留环境现有 `real-ip`（仅信任实际前置代理最小 CIDR）、限流与 CORS，通过 `plugin_config: api` 让高优先级拆分路由继承同一套策略。
- **自定义插件**。挂载 `APISIX_CUSTOM_PLUGINS_PATH` 对应的插件目录，在 APISIX 配置中设置 `apisix.extra_lua_path: "/usr/local/apisix/custom-plugins/?.lua"`。将使用的 `iam-sso-callback`、`iam-internal-auth` 加入 `plugins`，确保所有节点加载对应 Lua 文件后再发布路由。
- **内部调用**。先确认所有 Integration API 实例的 `GET /internal/authz` 成功响应含 `X-Client-Info`，再发布[业务路由](../guides/gateway.md#向上游传递调用方身份)。核对 `authz_endpoint` 仅指向可信 IAM 实例，限制上游直连。日志与追踪中排除 `apikey` 和身份头。回退旧版 Integration API 前先恢复原路由，否则插件会因缺少身份头返回 `502`。
- **Custom SSO 回调**。为每个入口发布 `/portal/sso/callback` 和 `/iam-admin/sso/callback` 的 GET 终止路由。各路由按 `http_host` 匹配，分别使用 `iam` 或 `iam-admin` 的 SSO Secret，以及对应入口 SSO API 的 `/sso/token`。回调地址须匹配 Client 的 `callbackEndpoints`。业务应用按同一方式发布自己的回调。见[路由示例](../guides/gateway.md#发布-custom-sso-回调)。
- **可选的 Custom SSO 登录和刷新**。在业务入口按需发布同一插件的 `mode: login` GET 与 `mode: refresh` POST 终止路由。启用 PKCE 时同时更新登录和回调路由。启用在线刷新时核对 Client 已启用 Refresh Token，再发布回调和刷新路由，保证两处的刷新 Cookie 路径一致。见[路由配置](../guides/gateway.md#启用-pkce-或在线刷新)。
- **SSO 凭据与日志**。将 SSO Secret 通过私有发布变量交付并限制 APISIX 管理面和 etcd 的读取权限。轮换时同步更新所有引用该 Secret 的回调和刷新路由并重新发布。登录、回调和刷新路径的日志与追踪须省略 query、Cookie 及认证头。
- **管理入口**。只将 `/api/iam/rpc/*` 转发到 Admin API，并去掉 `/api/iam` 前缀。Admin API 的 `/ready` 由容器本地探测。
- **规范路径与兼容**：规范入口为 `/api/iam/sso/user-info`、`/api/iam/sso/authz` 与 `/api/iam/internal/authz`（APISIX 仍为旧路径 `/api/iam/public/user-info`、`/api/iam/auth/authz`、`/api/iam/auth/internal-authz` 提供重写兼容）。

## 发布配置

集群共享的 `plugin_metadata` 只允许在 `<env>:iam` 的 manifest 中声明。其他 scope 声明后，校验返回 `400 GATEWAY_VALIDATION_FAILED`，问题代码为 `PLUGIN_METADATA_SCOPE_FORBIDDEN`。

每次仅向一个环境发布一个 scope，发布窗口暂停其他并发写入并备好已知良好配置。在**同一 Linux Bash 终端**（`curl >= 7.76` + `jq`）注入 `IAM_GATEWAY_URL`、`IAM_GATEWAY_CLIENT_SECRET` 与私有 `variables.json`。

**1. 试运行并确认计划**（以 `prod:iam` 为例；默认 `prune=false`，确需清理旧受管资源时显式改 `true`）：

```bash
set +x
gateway_apply() {
  local response
  if response=$(curl --disable --silent --show-error --fail-with-body \
    --header @<(printf 'apikey: %s\n' "$gateway_api_key") \
    --header 'Content-Type: application/json; charset=utf-8' \
    --data-binary @- --url "$gateway_endpoint/apply"); then
    printf '%s\n' "$response"
  else
    jq -r '.code | strings | select(test("^GATEWAY_[A-Z_]+$"))' <<<"$response" >&2 2>/dev/null
    return 1
  fi
}

preview_gateway() {
  unset preview_request recovery_request
  : "${IAM_GATEWAY_URL:?请设置 IAM_GATEWAY_URL}" "${IAM_GATEWAY_CLIENT_SECRET:?请设置 IAM_GATEWAY_CLIENT_SECRET}"
  gateway_endpoint=${IAM_GATEWAY_URL%/}
  gateway_api_key=$IAM_GATEWAY_CLIENT_SECRET
  local prune=false request preview
  request=$(jq -ne --argjson prune "$prune" \
    --rawfile yaml 'tmp/gateway-config/apisix/manifests/prod/iam.yaml' \
    --slurpfile variables 'variables.json' '
      if ($variables | length) == 1 and ($variables[0] | type) == "object"
      then {scope: "prod:iam", $yaml, variables: $variables[0], dryRun: true, $prune}
      else error("variables.json 必须含单个 JSON 对象") end
    ') || return
  preview=$(gateway_apply <<<"$request") || return
  jq -es --argjson prune "$prune" '
    (if length == 1 then .[0].data else null end)
    | if .outcome == "preview" and .dryRun == true and .prune == $prune and (.plan | type) == "object"
    then {plan, blocked: (.blocked // false), blockReason} else error("未确认本次发布选项") end
  ' <<<"$preview" || return
  if jq -e '.data.blocked == true' <<<"$preview" >/dev/null; then
    recovery_request=$(jq -e --slurpfile preview <(printf '%s' "$preview") '
      .dryRun = false | .recoveryToken = ($preview[0].data.recoveryToken | strings | select(length > 0))
    ' <<<"$request") || return
  else
    preview_request=$request
  fi
}
preview_gateway
```

确认 `plan.conflicts` 和 `plan.trafficConflicts` 均为空，核对 `creates`、`updates`、`deletes`、`ignored`。若 `blocked=true`，跳过第 2 步，按[失败与恢复](#失败与恢复)处理。

**2. 正式发布**（沿用已核对请求仅改 `dryRun=false`，随后回读 Admin API 并完成数据面检查）：

```bash
(
  set +x
  set -eu
  request=$(jq -e '.dryRun = false' <<<"${preview_request:?请先试运行并核对计划}")
  result=$(gateway_apply <<<"$request")
  jq -ers '
    (if length == 1 then .[0].data.outcome else null end)
    | if . == "applied" or . == "no_change" then .
    else error("发布结果待核实") end
  ' <<<"$result"
)
```

## 数据面检查

| 改动            | 通过标准                                                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 路由与 upstream | 经正式入口验证目标服务、rewrite 与响应；接管已有路由前按 URI/host 查重（`prune` 会保留未受管对象）                                              |
| SSO/OIDC/前端   | 核对各入口域名与 `http_host` 上游路由，按[OIDC 入口配置](authentication-and-session.md#oidc-入口配置)跑通登录回调、拒绝、Cookie/CORS            |
| Custom SSO 回调 | 在各入口登录 Portal 与 Admin，核对 `302` 落地、回调域的 host-only Cookie 和用户信息请求。确认落地 URL 省略 Token，且另一入口没有收到该 Cookie。 |
| 真实 IP 与限流  | 核对来源 IP 与限流（`policy: local` 按节点计数）                                                                                                |
| 请求关联        | 经正式入口请求受控 API，核对 `X-Request-Id` 与后端日志中的 `requestId`。带有效 `traceparent` 再验证后端记录同一 `traceId`                       |

Admin API 回读成功不替代数据面检查；任一入口未通过前暂缓放流。

启用 `iam-internal-auth` 后，用有效密钥和伪造的 `X-Client-Info` 请求受控业务接口。确认上游收到真实调用方身份，默认收不到 `apikey`。缺少或无效密钥应返回 `401`，已认证但不在白名单内的应用应收到 `403`。

启用 PKCE 后从业务登录路由发起授权，确认回调成功且清除 verifier Cookie。启用在线刷新后从业务域发起 POST，确认会话和刷新 Cookie 均轮换，响应体仅含期限。确认业务 API 的请求路径在刷新 Cookie 的适用范围之外。

## 失败与恢复

- **写入前拒绝**（400/401/409 `GATEWAY_BUSY`、`GATEWAY_SNAPSHOT_INVALID`、Consumer 存在子凭据）：修正原因或等待在途发布结束后重新试运行。
- **流量冲突**（`409 GATEWAY_TRAFFIC_CONFLICT`）会在写入前拒绝。根据 `data.trafficConflicts` 中的标识核对已存在的路由或证书，协调 URI、Host、方法或 SNI 后重新试运行。
- **所有权冲突**（`409 GATEWAY_OWNERSHIP_CONFLICT`）：`data.writeAttempted=false`。按 `data.conflicts` 检查占用相同标识的动态注册、其他 scope 或未受管资源。协调资源归属或调整 manifest 后重新试运行。
- **已确认补偿**（`502 GATEWAY_APPLY_ROLLED_BACK`）：触及配置已恢复（补偿期间已处理业务请求不受影响），查明原因后重新预览。
- **结果未知、补偿失败或 scope 阻断**（超时、断连、进程退出、`GATEWAY_APPLY_UNKNOWN`、`GATEWAY_ROLLBACK_FAILED`、`GATEWAY_BLOCKED`）时，**立即停止重发**，执行以下步骤。

1. 确认在途发布、补偿及可能延迟的写入已结束。断连不会取消发布。其他 scope 仍可发布，核验时协调暂停相关写入。
2. 通过受控 Admin API 回读涉及的对象、引用与 Consumer 子凭据。对照已知良好 YAML 手工修复并核验。
3. 对同一实例和 scope 再执行 `preview_gateway`。核对计划、冲突和阻断原因。仅当 `blocked=true` 且现场已确认安全时，执行下方恢复请求。该请求含试运行返回的 `recoveryToken`，不要打印请求或开启命令跟踪。重启会丢失内存阻断，若未阻断，现场核验后按正常流程发布。

```bash
recover_gateway() {
  set +x
  local request="${recovery_request:?请先核验现场并对阻断的 scope 试运行}" result
  unset recovery_request
  result=$(gateway_apply <<<"$request") || return
  jq -er '.data | select(.recovered == true) | .outcome | select(. == "applied" or . == "no_change")' <<<"$result"
}
recover_gateway
```

恢复成功后令牌失效。写入前拒绝或已确认补偿会保留原阻断和令牌。再次发生结果未知或补偿失败时令牌轮换，须重新核验。回读和数据面检查均通过后再恢复流量。

## 本地开发

从[开发环境模板](../../docker/.env.dev.example)准备 `docker/.env`，执行 `docker compose --env-file docker/.env -f docker/compose.dev.yaml up -d apisix` 启动 APISIX 和 etcd。Compose 默认挂载[开发 APISIX 配置](../../docker/gateway/apisix.dev.yaml)，可用 `APISIX_CONFIG_PATH` 覆盖（相对路径以 `docker/` 为基准）。

开发配置的 `allow_admin` 默认允许所有来源。测试环境如需将 `APISIX_ADMIN_PUBLISHED_HOST` 改为管理网 IP，先替换 APISIX 与 Gateway API 共用的 `IAM_GATEWAY_APISIX_ADMIN_KEY` 默认值，并通过防火墙或自定义配置的 `allow_admin` 限制访问来源。

开发发布使用仓库内的 IAM manifest。以示例准备 `variables.json`，将该 JSON 对象传入发布请求的 `variables` 字段，再按[发布配置](#发布配置)执行（scope 用 `dev:iam`）。[开发 IAM manifest](../../docker/gateway/iam.dev.example.yaml) · [发布变量 JSON 示例](../../docker/gateway/iam.dev.variables.example.json)

将 `IAM_SSO_SECRET` 和 `IAM_ADMIN_SSO_SECRET` 分别设为本地 `iam` 和 `iam-admin` 的 SSO Secret。示例值仅用于本地开发。按入口在 Client 中登记对应的 Portal 与 Admin 回调地址。
