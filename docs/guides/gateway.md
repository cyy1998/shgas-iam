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
