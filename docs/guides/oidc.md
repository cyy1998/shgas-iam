# OIDC 接入指南

先按[接入通用约定](shared-conventions.md)完成 Client 配置，再基于同一 issuer 的 Discovery 完成授权、兑换与退出。完整接口 Schema 与错误定义见受控非生产环境的 SSO API OpenAPI。

## 接入与端点

Issuer 为以 `/oidc` 结尾的完整 URL（如 `https://iam.example.com/oidc`），通过 `GET {issuer}/.well-known/openid-configuration` 获取 authorization、token、JWKS、UserInfo 与 end-session 端点。

- **固定入口与 Issuer**：内外网可能对应不同 issuer。RP 必须固定 issuer、按完整 issuer 缓存 Discovery 并校验响应中的 `iss`；即使公钥与 `sub` 相同，两个 issuer 的身份仍各自独立。续接、Code、Access Token 与退出必须回到原 issuer；错入口兑换 Code 可能终止共享应用会话。
- **能力范围**：支持 Authorization Code Flow、public `sub`、RS256 ID Token、opaque Access Token、PKCE S256、JSON UserInfo 与 RP-Initiated Logout；**不支持** `refresh_token`、`offline_access`、consent、pairwise `sub`、`claims`、MFA、`request`/`request_uri` 或动态注册。`client_id` 为应用不可变 `clientCode`。

| Client 类型  | Token 端点认证                                                                   |
| ------------ | -------------------------------------------------------------------------------- |
| Public       | `token_endpoint_auth_method=none`，form 传 `client_id`，强制 PKCE S256。         |
| Confidential | `client_secret_basic`（SSO Secret）+ 强制 PKCE S256；拒绝 `client_secret_post`。 |

Confidential 认证失败按 Client/IP 限流（60 秒窗口内失败 5 次暂时拒绝，成功兑换清零，限流不撤销 Code 或会话；可信代理配置见[OIDC 双入口配置](../releases/authentication-and-session.md#oidc-双入口配置)）。

## 最小接入示例

以 Confidential Client 为例（已登记 `https://app.example.com/callback` 与 `openid profile`），端点均取自同一 issuer 的 Discovery：

1. **发起授权跳转**：生成随机 `state`、`nonce` 与 PKCE `code_verifier`（`code_challenge = Base64URL(SHA-256(verifier))` 无填充）：

```http
GET {authorization_endpoint}?response_type=code&client_id=tender&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback&scope=openid%20profile&state={state}&nonce={nonce}&code_challenge={code_challenge}&code_challenge_method=S256
```

2. **回调校验与兑换 Code**：核对 `state` 与 `iss` 后，由业务后端提交 form（Basic 按 form URL 编码后以首个冒号分隔，与 body `client_id` 冲突直接拒绝）：

```http
POST {token_endpoint}
Authorization: Basic {base64(formEncode(client_id):formEncode(ssoSecret))}
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code&code={encoded_code}&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback&code_verifier={encoded_verifier}
```

成功直接返回标准 OAuth JSON（不包 IAM envelope，`expires_in` 以实际值为准）：

```json
{
  "access_token": "opaque-access-token",
  "token_type": "Bearer",
  "expires_in": 300,
  "id_token": "signed-id-token",
  "scope": "openid profile"
}
```

3. **验证 ID Token 与获取 UserInfo**：使用 Discovery 的 JWKS 验证 ID Token 签名（RS256）、`iss`、`aud`、期限与 `nonce`；按需调用 UserInfo 并核对返回 `sub` 一致：

```http
GET {userinfo_endpoint}
Authorization: Bearer {access_token}
```

## Redirect、响应模式与准入错误

- **精确匹配**：`redirect_uri` 与 `post_logout_redirect_uri` 须为绝对 HTTP(S) URL（禁 fragment、通配与模板），逐字精确匹配（含大小写、默认端口、query 顺序与末尾斜杠）。
- **响应模式与参数**：支持 `query`、`fragment`、`form_post`（`form_post` 对字段 HTML 转义并附 `Cache-Control: no-store`、`Referrer-Policy: no-referrer`）。回调未确认安全或参数非法时直接返回标准 JSON 错误。`prompt` 仅支持 `none` 或 `login`（`none` 不可组合），`max_age` 为非负安全整数（`0` 要求重新认证）。
- **应用准入拒绝**：开启准入策略且不匹配时按响应模式返回 `access_denied`、`iss` 与 `state`；交互式流程同时提供 `error_uri`（验证属于预期 issuer origin 且路径为 `/portal/application-access-denied` 后可引导用户查看提示），`prompt=none` 省略 `error_uri` 供后台静默处理；`temporarily_unavailable` 提示稍后重试。准入失败仅中断本次新授权，不影响既有会话或 Token。

## Token、Scope 与披露范围

| Scope               | 披露内容                                                                 |
| ------------------- | ------------------------------------------------------------------------ |
| `openid`            | 稳定不透明 `sub`（Subject Identifier）。                                 |
| `profile`           | `name`、`preferred_username`（不隐含任职）。                             |
| `phone`             | 存在时返回 `phone_number`。                                              |
| `iam:employments`   | 仅 UserInfo：有效任职（`isPrimary`、`organization`、`position`）与责任。 |
| `iam:authorization` | 仅 UserInfo：本 Client 已发布有效角色与有效全局角色（无角色为空数组）。  |

- **目录自定义属性**：具备 UserInfo 调用资格的应用（含仅配 `openid`）可在 UserInfo 顶层读取 `iam:custom_attributes`，获准披露任职时直属 `organization`、`position` 与责任目标 `targetOrganization` 各自提供 `customAttributes`（按属性编码索引，空值与空对象省略，随文档异步生效）。
- **动态 UserInfo vs 固定 ID Token**：UserInfo 按 Client **当前 `allowedScopes`** 与已发布资料裁剪（旧有效 Token 同样获得新增字段，变更存在异步延迟）；ID Token 在签发时永久固定 `iss`/`aud`/`sub`/`iat`/`exp`/`auth_time` 及 `nonce`/`profile`/`phone` 对应声明。

## HTTP、CORS 与兑换失败

- **端点约束**：Token 错误返回标准 OAuth JSON（`Cache-Control: no-store`，`401` 附 `WWW-Authenticate`，`503` 附 `Retry-After`）。UserInfo 支持 `GET`/`POST`，凭据走 `Authorization: Bearer` 或 `POST` form 的单个 `access_token`（禁混用或 query 传参）。Client 维护中 UserInfo 返回 `503`（`temporarily_unavailable`）并保留会话，Discovery/JWKS/退出不受阻断。
- **CORS 行为**：授权端点不开放 CORS；Discovery/JWKS 仅回显 `Origin`（不返回 `*`、不含 credentials）；Token 仅向 Public Client 已登记的 redirect origin 开放（Confidential 不开放）；UserInfo 对两类 Client 均按 Token 所属应用当前登记的 redirect origin 放行。
- **兑换失败与重认证**：Code 兑换失败或结果未知时，弃用旧 Code 并重新授权。认证并可靠定位原应用会话后，任何参数、Maintenance、PKCE、issuer 或期限校验失败都可能终止原 `ClientSession`（Public 撤销不以通过 PKCE 为前提，可能使同会话其他 Token 失效）。已有有效 IAM 登录但请求 `prompt=login` 或不满足 `max_age` 时返回 `login_required`，不会二次弹窗认证；重新授权不延长旧 Token 或根登录期限。

## 退出确认与取消

经 Discovery 的 end-session 端点发起退出：`id_token_hint` 须由原 issuer 签发且属当前 Client（允许过期，不可替代登录凭据）；提供 `post_logout_redirect_uri` 须同时带合法 hint 且精确匹配登记地址。确认退出终止提交时刻的当前 IAM 登录会话（取消不影响现有会话）；依赖故障时保留原 Cookie，不可认定退出成功。密钥轮换与过期 hint 兼容边界见[OIDC 签名密钥轮换](../releases/authentication-and-session.md#oidc-签名密钥轮换)。
