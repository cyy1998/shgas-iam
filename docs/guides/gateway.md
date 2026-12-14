# 网关配置接入

向运维取得目标环境的 Gateway 配置服务地址，向 IAM 管理员取得本应用的 Internal API Secret，每次请求通过 `apikey` 请求头传递（目标 Client 须启用且未删除，凭据仅存服务端）。详见[应用与凭据](shared-conventions.md#应用与凭据)。

## 第一次校验

设置 `IAM_GATEWAY_URL` 与 `IAM_GATEWAY_CLIENT_SECRET`，将 `test:tender` 替换为获准使用的 `<env>:<app>`，用最小 YAML 验证连通与认证（校验不访问 APISIX）：

```bash
curl --fail-with-body -sS -X POST "${IAM_GATEWAY_URL}/validate" \
  -H "Content-Type: application/json" -H "apikey: ${IAM_GATEWAY_CLIENT_SECRET}" \
  --data-binary '{"scope":"test:tender","yaml":"service: {}","variables":{}}'
```

HTTP `200` 且 `data.valid=true`、`data.resources.services=1` 表示通过。

## 准备应用配置

`scope` 格式为 `<env>:<app>`（小写字母或数字开头，可用小写字母、数字与连字符）。`app` 必须匹配认证 Client 编码。认证通过后，三个端点都会检查 `env` 是否等于实例的 `IAM_GATEWAY_ENV`。不一致时返回 `400 GATEWAY_SCOPE_ENV_MISMATCH`。域名、路径与插件范围由部署方统筹。

将完整 YAML 作为 `yaml` 字符串提交，`${NAME}` 占位符由 `variables` 映射注入（缺失则校验失败；私钥等秘密须走变量或外部秘密引用）：

```yaml
service: {}
upstreams:
  - key: api
    nodes: { "${API_NODE}": 1 }
routes:
  - key: api
    uri: /api/tender/*
    upstream: api
```

| YAML 资源                                                          | 生成的远端标识      |
| ------------------------------------------------------------------ | ------------------- |
| `service`                                                          | `<app>.<env>`       |
| `routes`、`upstreams`、`service.plugin_configs`、`ssls` 的本地 key | `<app>.<key>.<env>` |
| `consumers` 的本地 key                                             | `<app>_<key>_<env>` |
| `plugin_metadata` 的 key                                           | 插件名（集群共享）  |

普通路由用本地 key 引用 `upstream`/`plugin_config` 并自动关联本应用 `service`。`terminal: true` 可直接返回重定向。校验用户会话时，将 `forward-auth.uri` 指向 `/api/iam/sso/authz`。经网关读 Custom SSO 主体使用 `/api/iam/sso/user-info`。

只有 `<env>:iam` 可以声明集群共享的 `plugin_metadata`。其他应用 scope 声明此资源时，三个端点均返回 `400 GATEWAY_VALIDATION_FAILED`，`data.issues` 包含 `PLUGIN_METADATA_SCOPE_FORBIDDEN`。

## 向上游传递调用方身份

在业务服务的 `routes` 中添加受保护的路由。将 `authz_endpoint` 替换为 APISIX 可直连的可信 Integration API 地址，插件会向该地址发送调用方的 `apikey`。保留 IAM 自身的 `/api/iam/internal/*` 路由，让 IAM 直接校验密钥。

```yaml
- key: internal
  uri: /api/tender/internal/*
  upstream: api
  plugins:
    iam-internal-auth:
      authz_endpoint: https://integration-api.example.net/internal/authz
      allowed_clients: [purchase, inventory]
```

插件先清除请求自带的 `X-Client-Info`，再用 `GET /internal/authz` 校验密钥。认证成功后，插件默认删除 `apikey`，将 IAM 返回的 [`X-Client-Info`](internal-api.md#调用方身份) 写入上游请求。仅在上游必须接收原始密钥时设置 `strip_apikey: false`。

- 省略 `allowed_clients` 时允许所有通过认证的应用。配置时填写不重复的 Client Code，至少一个，每个 1 至 64 个 Unicode 字符。插件区分大小写并完整匹配。
- `timeout_ms` 默认 3000，范围 500 至 15000。HTTPS 默认校验证书，生产环境保留 `ssl_verify: true`。
- 缺少、重复或无效的密钥返回 `401`，白名单拒绝返回 `403`。IAM 返回 `200` 但身份头缺失或无效，或返回非 `200` 且非 `4xx`/`5xx` 响应时返回 `502`，鉴权请求失败时返回 `503`。IAM 的 `4xx`/`5xx` 响应保留状态码、响应体及可用的 `Content-Type` 和 `Retry-After`。

## 发布 Custom SSO 回调

为每个已登记的 APISIX 回调地址发布按 Host 和路径匹配的 GET 路由。使用 `terminal: true` 让插件完成响应，使用 `plugin_config: api` 取得请求 ID 和所在环境的共享策略。选择能优先于前端通配路由的优先级。以下为 `<env>:tender` 的示例。

```yaml
service:
  plugin_configs:
    - key: api
      plugins:
        request-id:
          header_name: X-Request-Id
          include_in_response: true
routes:
  - key: sso-callback
    uri: /tender/sso/callback
    methods: [GET]
    priority: 10
    terminal: true
    vars: [[http_host, "==", "${TENDER_HOST}"]]
    plugin_config: api
    plugins:
      iam-sso-callback:
        client_code: tender
        client_secret: "${TENDER_SSO_SECRET}"
        token_endpoint: "${IAM_SSO_TOKEN_ENDPOINT}"
```

- 现有路由默认使用 `mode: callback`。将 `token_endpoint` 指向网关可达的对应 IAM SSO API `/sso/token`。
- `callback` 和 `refresh` 的 `client_secret` 只接受 `${VAR}`。将 Client 当前的 SSO Secret 放入对应的私有发布变量。`secret://` 和 `vault://` 引用会触发 `SECRET_REFERENCE_REQUIRED`。
- 插件调用兑换和刷新端点时将 `X-Real-IP` 和 `X-Forwarded-For` 都设为 APISIX 的 `ngx.var.remote_addr`。
- 插件移除落地地址已有的 `state`，仅用 IAM 兑换响应中的 `data.state` 写入新值。开启 `append_token_query` 时，插件也用 `data.sid` 写入 `token`，替换已有同名参数。其余查询参数及 fragment 保留。
- 各模式的 `client_code` 须匹配 scope 应用名，否则校验返回 `IAM_SSO_CALLBACK_CLIENT_SCOPE_FORBIDDEN`。`<env>:iam` 可以为其他 Client 发布路由。
- 插件默认仅允许落地地址与 APISIX 看到的请求协议和 Host 同 origin。前置代理终止 TLS 或业务需要跨 origin 跳转时，显式配置 `allowed_redirect_origins`，只登记受信任的完整 origin。Cookie 始终写在回调域。
- `cookie_secure` 默认 `auto`，依据 APISIX 的 HTTPS 请求或 `X-Forwarded-Proto: https` 设置 `Secure`。仅从受信任的前置代理接受转发头，也可在 HTTPS 入口将 `cookie_secure` 显式设为 `true`。保留 `append_token_query` 的默认值 `false`。

各入口分别配置对应的 Host 和兑换端点。完整示例见[开发 IAM manifest](../../docker/gateway/iam.dev.example.yaml)。

### 启用 PKCE 或在线刷新

按需将以下终止路由添加到同一 manifest 的 `routes`。`login` 和 `refresh` 可以独立启用。示例复用回调的 Host 和共享插件配置。

```yaml
- key: sso-login
  uri: /tender/sso/login
  methods: [GET]
  priority: 10
  terminal: true
  vars: [[http_host, "==", "${TENDER_HOST}"]]
  plugin_config: api
  plugins:
    iam-sso-callback:
      mode: login
      client_code: tender
      authorize_endpoint: "${IAM_SSO_AUTHORIZE_ENDPOINT}"
      callback_endpoint: "${TENDER_SSO_CALLBACK_ENDPOINT}"
      pkce_enabled: true
      pkce_cookie_path: /tender/sso/callback
- key: sso-refresh
  uri: /tender/sso/refresh
  methods: [POST]
  priority: 10
  terminal: true
  vars: [[http_host, "==", "${TENDER_HOST}"]]
  plugin_config: api
  plugins:
    iam-sso-callback:
      mode: refresh
      client_code: tender
      client_secret: "${TENDER_SSO_SECRET}"
      token_refresh_endpoint: "${IAM_SSO_TOKEN_REFRESH_ENDPOINT}"
      refresh_cookie_path: /tender/sso/refresh
```

- 启用 S256 PKCE 时，将 `authorize_endpoint` 指向对应入口的 `/sso/authorize`，并将可选的 `callback_endpoint` 设为 Client 已登记的完整回调地址。浏览器通过 GET 访问登录路由，传入 `redirectUrl` 及可选的 `state`、`prompt`、`max_age`。登录路由省略 `client_secret`。
- 同时在 `login` 和 `callback` 设置 `pkce_enabled: true`。两处使用相同的 `pkce_cookie_path`，建议设为回调路由的 URI。路径默认 `/`。`pkce_ttl_seconds` 默认为 600 秒，可在登录路由上设置 60 至 1800 秒。verifier 按授权事务分 Cookie 存储，并发标签页互不覆盖。
- 启用在线刷新时，在 Client 开启 `refreshToken.enabled`，将 `token_refresh_endpoint` 指向对应入口的 `/sso/token/refresh`。回调路由默认 `refresh_token_cookie: false`，仅在显式设置 `refresh_token_cookie: true` 且配置非根路径的 `refresh_cookie_path` 时才写入 Refresh Token Cookie。
- 在 `callback` 和 `refresh` 配置相同的非根 `refresh_cookie_path`，建议设为刷新路由的 URI，防止浏览器将 Refresh Token Cookie 发送给同主机的业务 API。
- 浏览器向刷新路由发送 POST。网关拒绝 `Sec-Fetch-Site: cross-site`。请求带 `Origin` 时，默认要求它匹配当前请求 origin。配置 `allowed_redirect_origins` 时，网关改用该列表校验。后端刷新返回 401 时网关清除会话和刷新 Cookie。429、503 及其他 5xx 保留 Cookie。

## 校验、预览、发布

三个端点均为 `POST` JSON，响应 `{code, data, message}`：

| 端点        | 请求体                                                | 成功判断                                                                |
| ----------- | ----------------------------------------------------- | ----------------------------------------------------------------------- |
| `/validate` | `scope`、`yaml`、可选 `variables`                     | 核对 `data.valid` 与资源计数。                                          |
| `/diff`     | 同上                                                  | `data.outcome=preview`，核对创建、更新、删除候选、忽略项和冲突。        |
| `/apply`    | 上述字段 + 可选布尔 `dryRun`、`prune`（默认 `false`） | 试运行返回 `preview`；正式发布重读远端后返回 `applied` 或 `no_change`。 |

正式 `/apply` 从读取到完成写入或补偿期间，同一实例的新正式发布和试运行均返回 `409 GATEWAY_BUSY`。多个试运行可以并发。`/diff` 随时可用，写入期间可能读到中间状态。

仅正式 `/apply` 且 `prune: true` 才会删除本 scope 下已从 YAML 移除的 `repo-manifest` 资源（保留动态注册、其他 scope 与未受管资源）；待删 Consumer 存在独立子凭据或无法确认列表为空时，正式发布在写入前拒绝。APISIX 回读的 SSL 私钥已加密，重复提交同一证书仍可能触发更新。

APISIX 列表结构、分页或资源键异常时，请求返回 `502 GATEWAY_REMOTE_INVALID`。单条记录内容不可读或标识与键不符时，若键命中声明、符合本 scope 的命名规则或标签指向本 scope，请求也会失败。其他坏记录只在 `data.plan.ignored` 中标为 `unreadable`。

声明的标识已被动态注册、其他 scope 或未受管资源占用时，`/diff` 和试运行会在 `data.plan.conflicts` 列出对应 `{kind, id, reason}`。即使配置内容相同，也需要先处理所有权冲突。

不同标识的外部路由或证书仍可能占用相同流量。预览的 `data.plan.trafficConflicts` 按 `kind`、`id`、`conflictingId` 列出冲突双方，`owner` 表示远端归属。检查范围如下。

- `route_overlap` 检查精确 URI 和末尾 `*` 前缀。Host 支持 `*.` 通配和 `host`、`http_host` 等值条件，省略端口匹配任意端口。方法和 Host 未指定时不限。双方都有其他 `vars` 条件时，仅在条件集合一致时报告冲突。
- `sni_overlap` 检查去掉首尾空白且忽略大小写后完全相同的 SNI。

## 判断结果与恢复

| 响应                                                                                            | 接入方动作                                                                                                                                      |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `400` 输入/YAML 校验失败、`401` 认证失败                                                        | 按顶层 `code` 与 `data.issues` 修正请求、YAML 或凭据后重验。                                                                                    |
| `409 GATEWAY_BUSY`                                                                              | 等待原发布结束后再发起。                                                                                                                        |
| `409 GATEWAY_OWNERSHIP_CONFLICT`                                                                | 此次发布在写入前拒绝，`data.writeAttempted=false`。按 `data.conflicts` 调整声明或与资源所有方协调，再重新预览。                                 |
| `409 GATEWAY_TRAFFIC_CONFLICT`                                                                  | 写入前拒绝。按 `data.trafficConflicts` 协调路由或证书归属，再重新预览。                                                                         |
| `502 GATEWAY_APPLY_ROLLED_BACK`                                                                 | 本次发布失败且已确认补偿，查明原因后重新预览。                                                                                                  |
| `503 GATEWAY_ROLLBACK_FAILED`、`GATEWAY_APPLY_UNKNOWN`、`GATEWAY_BLOCKED`，或正式发布超时、断连 | **立即停止重发**，向运维提供 `scope` 与已知结果按[失败与恢复](../releases/apisix-gateway-release.md#失败与恢复)核对现场（原请求可能仍在运行）。 |

阻断只影响当前 scope 的正式发布。`GATEWAY_APPLY_UNKNOWN` 和 `GATEWAY_ROLLBACK_FAILED` 返回 `data.recoveryToken`。遗漏响应时，用同一 scope 调用 `/diff` 或试运行，读取 `data.blocked=true`、`data.blockReason` 和 `data.recoveryToken`。未阻断时省略这些字段。

现场核验后，在正式 `/apply` 请求体加入 `recoveryToken` 字符串（1 至 256 个字符），仍须提供 `apikey`。缺少令牌或令牌错误时，`503 GATEWAY_BLOCKED` 仅返回 `data.scope` 和 `data.reason`。未阻断或试运行时携带令牌会返回 `400 GATEWAY_INPUT_INVALID`。成功恢复返回 `data.recovered=true`。请勿记录令牌或自动重试。

`writeAttempted` 仅表示尝试过写入；业务路由实际生效由运维完成[数据面检查](../releases/apisix-gateway-release.md#数据面检查)。
