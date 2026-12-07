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

`scope` 格式为 `<env>:<app>`（小写字母或数字开头，可用小写字母、数字与连字符），`app` 必须匹配认证 Client 编码；域名、路径与插件范围由部署方统筹。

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

普通路由用本地 key 引用 `upstream`/`plugin_config` 并自动关联本应用 `service`。`terminal: true` 可直接返回重定向。业务路由接入 IAM 鉴权时，`forward-auth.uri` 对用户会话指向 `/api/iam/sso/authz`，对 M2M 应用密钥指向 `/api/iam/internal/authz`，经网关读 Custom SSO 主体使用 `/api/iam/sso/user-info`。

只有 `<env>:iam` 可以声明集群共享的 `plugin_metadata`。其他应用 scope 声明此资源时，三个端点均返回 `400 GATEWAY_VALIDATION_FAILED`，`data.issues` 包含 `PLUGIN_METADATA_SCOPE_FORBIDDEN`。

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

- `client_secret` 只接受 `${VAR}`。将 Client 当前的 SSO Secret 放入对应的私有发布变量。`secret://` 和 `vault://` 引用会触发 `SECRET_REFERENCE_REQUIRED`。
- 将 `token_endpoint` 指向网关可达的对应 IAM SSO API `/sso/token`。插件将 `X-Real-IP` 和 `X-Forwarded-For` 都设为 APISIX 的 `ngx.var.remote_addr`。
- 插件移除落地地址已有的 `state`，仅用 IAM 兑换响应中的 `data.state` 写入新值。开启 `append_token_query` 时，插件也用 `data.sid` 写入 `token`，替换已有同名参数。其余查询参数及 fragment 保留。
- 应用 scope 的 `client_code` 须匹配 scope 应用名，否则校验返回 `IAM_SSO_CALLBACK_CLIENT_SCOPE_FORBIDDEN`。`<env>:iam` 可以发布其他 Client 的回调。
- 插件默认仅允许落地地址与 APISIX 看到的请求协议和 Host 同 origin。前置代理终止 TLS 或业务需要跨 origin 跳转时，显式配置 `allowed_redirect_origins`，只登记受信任的完整 origin。Cookie 始终写在回调域。
- `cookie_secure` 默认 `auto`，依据 APISIX 的 HTTPS 请求或 `X-Forwarded-Proto: https` 设置 `Secure`。仅从受信任的前置代理接受转发头，也可在 HTTPS 入口将 `cookie_secure` 显式设为 `true`。保留 `append_token_query` 的默认值 `false`。

各入口分别配置对应的 Host 和兑换端点。完整示例见[开发 IAM manifest](../../docker/gateway/iam.dev.example.yaml)。

## 校验、预览、发布

三个端点均为 `POST` JSON，响应 `{code, data, message}`：

| 端点        | 请求体                                                | 成功判断                                                                |
| ----------- | ----------------------------------------------------- | ----------------------------------------------------------------------- |
| `/validate` | `scope`、`yaml`、可选 `variables`                     | 核对 `data.valid` 与资源计数。                                          |
| `/diff`     | 同上                                                  | `data.outcome=preview`，核对创建、更新、删除候选、忽略项和冲突。        |
| `/apply`    | 上述字段 + 可选布尔 `dryRun`、`prune`（默认 `false`） | 试运行返回 `preview`；正式发布重读远端后返回 `applied` 或 `no_change`。 |

仅正式 `/apply` 且 `prune: true` 才会删除本 scope 下已从 YAML 移除的 `repo-manifest` 资源（保留动态注册、其他 scope 与未受管资源）；待删 Consumer 存在独立子凭据或无法确认列表为空时，正式发布在写入前拒绝。APISIX 回读的 SSL 私钥已加密，重复提交同一证书仍可能触发更新。

声明的标识已被动态注册、其他 scope 或未受管资源占用时，`/diff` 和试运行会在 `data.plan.conflicts` 列出对应 `{kind, id, reason}`。即使配置内容相同，也需要先处理所有权冲突。

## 判断结果与恢复

| 响应                                                                                            | 接入方动作                                                                                                                                      |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `400` 输入/YAML 校验失败、`401` 认证失败                                                        | 按顶层 `code` 与 `data.issues` 修正请求、YAML 或凭据后重验。                                                                                    |
| `409 GATEWAY_BUSY`                                                                              | 等待原发布结束后再发起。                                                                                                                        |
| `409 GATEWAY_OWNERSHIP_CONFLICT`                                                                | 此次发布在写入前拒绝，`data.writeAttempted=false`。按 `data.conflicts` 调整声明或与资源所有方协调，再重新预览。                                 |
| `502 GATEWAY_APPLY_ROLLED_BACK`                                                                 | 本次发布失败且已确认补偿，查明原因后重新预览。                                                                                                  |
| `503 GATEWAY_ROLLBACK_FAILED`、`GATEWAY_APPLY_UNKNOWN`、`GATEWAY_BLOCKED`，或正式发布超时、断连 | **立即停止重发**，向运维提供 `scope` 与已知结果按[失败与恢复](../releases/apisix-gateway-release.md#失败与恢复)核对现场（原请求可能仍在运行）。 |

`writeAttempted` 仅表示尝试过写入；业务路由实际生效由运维完成[数据面检查](../releases/apisix-gateway-release.md#数据面检查)。
