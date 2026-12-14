# OIDC 接入指南

先按[接入通用约定](shared-conventions.md)完成 Client 配置，再基于同一 issuer 的 Discovery 完成授权、兑换与退出。完整接口 Schema 与错误定义见受控非生产环境的 SSO API OpenAPI。

## 接入与端点

Issuer 为以 `/oidc` 结尾的完整 URL（如 `https://iam.example.com/oidc`），通过 `GET {issuer}/.well-known/openid-configuration` 获取 authorization、token、JWKS、UserInfo 与 end-session 端点。

- **固定入口与 Issuer**。内外网可能对应不同 issuer。RP 必须固定 issuer、按完整 issuer 缓存 Discovery 并校验响应中的 `iss`。即使公钥与 `sub` 相同，两个 issuer 的身份仍各自独立。续接、Code、Access Token 与退出必须回到原 issuer。
- **Discovery 与 JWKS**。Discovery 的 `grant_types_supported` 为 `["authorization_code", "refresh_token"]`，`claims_supported` 列出 ID Token 和 UserInfo 支持的声明。Discovery 和 JWKS 均返回 `Cache-Control: public, max-age=300`。
- **能力范围**：支持 Authorization Code Flow、在线 Refresh Token、public `sub`、RS256 ID Token、opaque Access Token、PKCE S256、JSON UserInfo 与 RP-Initiated Logout。未实现的能力包括 `offline_access`、consent、pairwise `sub`、`claims`、MFA、`request`/`request_uri` 和动态注册。`client_id` 为应用不可变 `clientCode`。

| Client 类型  | Token 端点认证                                                                | PKCE                                       |
| ------------ | ----------------------------------------------------------------------------- | ------------------------------------------ |
| Public       | `none`，form 传 `client_id`。                                                 | 始终要求 S256。                            |
| Confidential | `client_secret_basic`（默认）或 `client_secret_post`，使用同一个 SSO Secret。 | `pkceRequired` 默认为 `true`，可显式关闭。 |

按 Client 登记的 `tokenEndpointAuthMethod` 选择认证方式。使用 `client_secret_post` 时，将 `client_id` 与 `client_secret` 放在 `application/x-www-form-urlencoded` 请求体，省略 `Authorization`。关闭强制 PKCE 后，授权请求可省略 `code_challenge` 和 `code_challenge_method`。如果授权使用了 PKCE，兑换必须提交匹配的 `code_verifier`。只有绑定了 PKCE 的 Code 才接受 `code_verifier`。

Confidential 认证按 Client 和 IP 计数。默认在 60 秒窗口内失败 5 次后，Code 兑换和刷新均返回 `429 invalid_client`。按 `Retry-After` 指示的秒数等待后重试。成功兑换会清零，限流期间仍可在有效期内使用已有凭据。可信代理配置见 [OIDC 入口配置](../releases/authentication-and-session.md#oidc-入口配置)。

## 最小接入示例

以 Confidential Client 为例（已登记 `https://app.example.com/callback` 与 `openid profile`），端点均取自同一 issuer 的 Discovery：

1. **发起授权跳转**。生成随机 `state`、`nonce` 与 PKCE `code_verifier`。`code_challenge = Base64URL(SHA-256(verifier))`，固定 43 个字符并省略填充。`state` 和 `nonce` 可省略，传入时须非空白且无控制字符。IAM 原样回传有效的 `state`。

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

3. **验证 ID Token 与获取 UserInfo**。使用 Discovery 的 JWKS 验证 ID Token 签名（RS256）、`iss`、`aud`、期限与 `nonce`。按需调用 UserInfo 并核对返回的 `sub` 是否一致。

```http
GET {userinfo_endpoint}
Authorization: Bearer {access_token}
```

## Redirect、响应模式与准入错误

- **精确匹配**。Web 应用登记绝对 HTTP(S) `redirect_uri` 和 `post_logout_redirect_uri`，省略 fragment、通配符、模板及 URL 凭据。匹配区分大小写、默认端口、query 顺序与末尾斜杠。
- **原生 Public Client**。使用动态端口时，登记省略端口的 `http://127.0.0.1/callback` 或 `http://[::1]/callback`。发起授权或退出时填入监听端口（1–65535），其余部分须与各自登记值完全相同。兑换时须传回本次授权实际使用的 `redirect_uri`，包含端口。授权和退出也可登记反向域名私有 Scheme，例如 `com.example.app:/callback`。私有 Scheme 匹配完整地址。参见 [RFC 8252 § 7](https://www.rfc-editor.org/rfc/rfc8252#section-7)。
- **响应模式**。支持 `query`、`fragment`、`form_post`。`form_post` 对字段执行 HTML 转义，响应带 `Cache-Control: no-store` 和 `Referrer-Policy: no-referrer`。IAM 验证 Client 和回调地址后，按响应模式回传授权参数错误。重复的 `client_id` 或 `redirect_uri` 在本地报错。重复的 `state` 不回传，重复的 `response_mode` 使用 `query`。本地错误默认使用标准 JSON。授权、续接和退出请求显式接受 `text/html` 时返回同一状态的 HTML 错误页。
- **应用准入拒绝**。开启准入策略且不匹配时按响应模式返回 `access_denied`、`iss` 和可选 `state`。交互式流程同时提供 `error_uri`。验证其 origin 属于预期 issuer、路径为 `/portal/application-access-denied` 后，可引导用户查看提示。`prompt=none` 省略 `error_uri`。收到 `temporarily_unavailable` 时稍后重试。准入失败只中断本次新授权。

## 授权请求与重认证

- `response_type` 只支持 `code`。缺失或为空时返回 `invalid_request`，传入其他值时返回 `unsupported_response_type`。
- `prompt` 接受空格分隔的值。`none` 须单独使用，否则返回 `invalid_request`。未使用 `none` 时，IAM 忽略未知扩展值。包含 `consent` 时返回 `consent_required`，包含 `select_account` 时返回 `account_selection_required`。
- `max_age` 使用十进制非负安全整数表示允许距上次认证的秒数。`0` 要求重新认证。正数须以 `1`–`9` 开头，只含数字，最大为 `9007199254740991`。空值、前导零、符号、小数、指数和空白均无效。
- `/oidc/auth` 可传 `id_token_hint`。IAM 验证签名和 issuer，并以其中的 `sub` 检查当前主体。`prompt=login`、`max_age` 要求更新认证或当前主体与 hint 不匹配时，交互请求进入统一登录页。使用 `prompt=none` 时，无有效根会话、认证时间不满足或主体不匹配均返回 `login_required`。同用户且访问上下文相同时重新认证会原地刷新认证事实，保持根会话及其他应用会话。换号会创建新根并尽力撤销旧根。见[登录与应用会话](../features/login-and-session.md#登录与应用会话)。

## Token、Scope 与披露范围

| Scope                   | 披露内容                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------- |
| `openid`                | 稳定不透明的 `sub`（Subject Identifier）。                                         |
| `profile`               | 仅 `name` 和 `preferred_username`。                                                |
| `phone`                 | 存在时返回 `phone_number`。                                                        |
| `iam:custom_attributes` | 仅在 UserInfo 的 `iam:custom_attributes` 中返回用户自定义属性。                    |
| `iam:employments`       | 仅在 UserInfo 中返回有效任职及责任，含组织、岗位和责任目标组织的自定义属性。       |
| `iam:authorization`     | 仅在 UserInfo 中返回本 Client 已发布的有效角色及有效全局角色。无角色时返回空数组。 |

- **授权范围**。授权须请求 `openid`。IAM 忽略未知或 Client 未配置的非 `openid` scope。兑换响应的 `scope` 返回实际授予的范围。
- **UserInfo**。`/oidc/me` 按已签发 Access Token 的 `scope` 读取当前已发布资料。范围仅含 `openid` 时返回 `{ sub }`。调整 `allowedScopes` 后，已签发的 Access Token 继续使用原 scope。新授权和刷新使用最新配置。
- **自定义属性**。`openid iam:custom_attributes` 只返回 `sub` 和已发布的用户属性。`openid iam:employments` 独立返回任职的 `isPrimary`、`organization`、`position` 和 `responsibilities`。直属组织、岗位与责任目标 `targetOrganization` 各自携带 `customAttributes`。属性以编码为键，省略空值与空对象。
- **ID Token**。签发时固定 `iss`、`aud`、`sub`、`iat`、`exp` 与 `auth_time`。根会话记录了认证方式时，`amr` 为认证方式的数组。`nonce` 和资料声明取决于授权请求与实际披露范围。ID Token 始终省略自定义属性和任职。重新授权和重认证均不延长旧 Token 的有效期。

升级时，IAM 为原先允许 `profile` 的 Client 在 `allowedScopes` 中追加 `iam:custom_attributes`。需要用户属性的应用须在授权请求中显式加入该 scope 并重新授权。旧 Access Token 和 Refresh Token 不会自动获得新增范围。

## 在线刷新

为 Client 开启 `refreshToken.enabled` 后，Code 兑换会返回 `refresh_token`。向同一 issuer 的 Token 端点发送 form 请求，沿用登记的 Client 认证方式。以下请求适用于 Public Client。

```http
POST {token_endpoint}
Content-Type: application/x-www-form-urlencoded

grant_type=refresh_token&client_id={client_id}&refresh_token={refresh_token}&scope=openid
```

- **Scope**。省略 `scope` 时继承该授权最初授予的范围与 Client 当前允许范围的交集。显式填写时须包含 `openid`，且只能选取该交集内的 scope，否则返回 `invalid_scope`。单次刷新缩小 Access Token 的 scope 不会永久缩减 Refresh Token 原本获授的 scope（参见 [RFC 6749 §6](https://www.rfc-editor.org/rfc/rfc6749#section-6)），如需超出原授权的新 scope 仍须重新授权。
- **响应**。成功后用响应中的新 `refresh_token` 替换旧值。IAM 按刷新后的 scope 签发 Access Token 和 RS256 ID Token。ID Token 保留 `iss`、`aud` 和 `sub`，使用新 `iat`，省略 `nonce`，`auth_time` 与 `amr` 保留原授权的认证时间与方式。使用 JWKS 验证签名并核对 issuer、audience 和期限。参见 [OIDC Core 12.2](https://openid.net/specs/openid-connect-core-1_0.html#RefreshTokenResponse)。
- **重试与重放**。默认 5 秒内（且不超过新 Access Token 过期时间）可用上一代令牌按相同 scope 重试并取得原响应，前提是后继令牌尚未使用。超出宽限或在后继令牌使用后再提交已消费的令牌，IAM 返回 `invalid_grant` 并尝试撤销整个令牌族、当前 Access Token 和最近记录的 64 个仍有效的历史 Access Token。未绑定发送者的 Public Client 共用该可配置宽限以规避多标签页并发误杀；如需严格零宽限重放检测，可将 `IAM_SSO_API_REFRESH_TOKEN_GRACE_WINDOW_MS` 设为 `0`。根会话失效后须重新登录。
- **暂态失败**。维护期间返回 `503`（`temporarily_unavailable`）与 `Retry-After`，令牌保持原有效期。Confidential Client 的刷新与 Code 兑换共用 Client/IP 认证失败配额。达到限制时返回 `429`（`invalid_client`）与 `Retry-After`。

## HTTP、CORS 与兑换失败

- **端点约束**。Token 错误返回标准 OAuth JSON 并带 `Cache-Control: no-store`。Basic 认证失败或提供了无效的 `Authorization` 请求头时，返回 `401 invalid_client` 和 Basic `WWW-Authenticate`。使用 `client_secret_post` 或 `none` 认证失败时返回 `400 invalid_client`。依赖暂不可用时返回 `503` 和 `Retry-After`。UserInfo 支持 `GET` 和 `POST`。凭据通过 `Authorization: Bearer` 或 `POST` form 的单个 `access_token` 发送，每次请求只使用一种方式。query 中的 `access_token` 会被拒绝。UserInfo 的 `400`、`401` 和 `403` 响应附 Bearer `WWW-Authenticate`。Client 维护中 UserInfo 返回 `503`（`temporarily_unavailable`）和 `Retry-After`，保留会话。Discovery、JWKS 与 IAM 退出仍可用。
- **CORS 行为**。授权端点通过浏览器导航访问。Discovery 和 JWKS 回显 `Origin`。Token 仅对 Public Client 已登记的 HTTP(S) 回调 origin 返回 `Access-Control-Allow-Origin`。UserInfo 对两类 Client 均按 Token 所属应用当前登记的 HTTP(S) 回调 origin 放行。实际请求来自未登记 origin 时仍按协议处理，响应省略 `Access-Control-Allow-Origin`，浏览器据此限制跨域读取。Token 与 UserInfo 的预检返回 `204`，实际响应仍检查 Client 和 origin。
- **兑换失败**。Public 与 Confidential Client 使用相同规则。认证、维护状态和请求参数格式在消费前检查。Code 消费后若校验失败，须重新授权。检测到 Code 重放时，IAM 尝试撤销该 Code 签发的 Access Token 及其 Refresh Token 族。保存或交付 Token 失败时，IAM 尝试清理此次签发的凭据，只有补偿结果未知时才有界尝试撤销原 `ClientSession`。兑换结果未知时，弃用旧 Code 并重新授权。见 [ADR-0035](../adr/0035-unify-user-and-client-session-lifecycles.md#一次消费失败撤销与直接-token-定位)。

## 退出确认与取消

通过 Discovery 的 `end_session_endpoint` 发起退出。传入 `post_logout_redirect_uri` 时，用合法 `id_token_hint` 或 `client_id` 标识应用，退出地址须与登记值精确匹配。hint 须由原 issuer 签发，允许过期，空值无效。两者同时提供时，`client_id` 须与 hint 的 Client 一致。发起退出和提交确认时均会检查当前根会话与 hint 的主体是否一致，主体不同则拒绝请求。参见 [RP-Initiated Logout](https://openid.net/specs/openid-connect-rpinitiated-1_0.html) 和 [OIDC 签名密钥轮换](../releases/authentication-and-session.md#oidc-签名密钥轮换)。

- 有效根会话需要用户确认。确认后终止提交时的当前根会话。取消时保留会话并以 `303` 跳转 `/oidc/session/end/cancelled`。
- 无有效根会话时，校验退出请求后直接返回 `303`。退出目的地为已验证的 `post_logout_redirect_uri`，传入的 `state` 随回跳返回。省略退出地址时跳转 `/oidc/session/end/success`。
- 依赖故障时保留原 Cookie，接入方应按退出未确认处理。
