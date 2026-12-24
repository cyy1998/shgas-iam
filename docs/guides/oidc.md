# OIDC 接入指南

先按[接入通用约定](shared-conventions.md)完成 Client 配置，再基于同一 issuer 的 Discovery 完成授权、兑换与退出。完整接口 Schema 与错误定义见受控非生产环境的 SSO API OpenAPI。

## 接入与端点

Issuer 是以 `/oidc` 结尾的完整 URL，例如 `https://iam.example.com/oidc`。用 `GET {issuer}/.well-known/openid-configuration` 获取端点。OAuth 客户端也可从 `https://iam.example.com/.well-known/oauth-authorization-server/oidc` 读取同一份元数据。IAM 兼容 `{issuer}/.well-known/oauth-authorization-server`。

- **固定入口与 issuer**。内外网可能对应不同 issuer。RP 须按完整 issuer 缓存 Discovery，并校验响应中的 `iss`。即使公钥与 `sub` 相同，两个 issuer 的身份仍各自独立。登录续接、Code 兑换、刷新、UserInfo、撤销、内省与退出均须回到原 issuer。
- **Discovery 与 JWKS**。从 Discovery 读取 `authorization_endpoint`、`token_endpoint`、`jwks_uri`、`userinfo_endpoint`、`revocation_endpoint`、`introspection_endpoint` 与 `end_session_endpoint`。`grant_types_supported` 为 `["authorization_code", "refresh_token"]`，`claims_supported` 包含 `amr` 和 `sid`。Discovery 和 JWKS 均返回 `Cache-Control: public, max-age=300`。
- **能力范围**。IAM 支持授权码流程、在线刷新、public `sub`、RS256 ID Token、不透明 Access Token、PKCE S256、JSON UserInfo、RP-Initiated Logout 和 Back-Channel Logout。未实现的能力包括 `offline_access`、consent、pairwise `sub`、`claims`、MFA、`request`、`request_uri` 和动态注册。`client_id` 是应用不可变的 `clientCode`。

| Client 类型  | 令牌端点认证                                                                  | PKCE                                                   |
| ------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------ |
| Public       | 仅 `none`，在表单中传 `client_id`。                                           | 始终要求 S256。                                        |
| Confidential | 默认同时允许 `client_secret_basic` 和 `client_secret_post`，共用 SSO Secret。 | `pkceRequired` 默认为 `true`，可为兼容旧应用显式关闭。 |

`token_endpoint_auth_methods_supported` 列出服务端能力。接入时按 Client 的 `tokenEndpointAuthMethods` 选择一种已启用的方式。列表须非空且无重复。旧配置的单值 `tokenEndpointAuthMethod` 仍生效，两个字段不能同时设置。

每次请求只用一种认证方式。使用 `client_secret_post` 时，在 `application/x-www-form-urlencoded` 请求体中传 `client_id` 和 `client_secret`，省略 `Authorization`。关闭强制 PKCE 后可同时省略 `code_challenge` 和 `code_challenge_method`。只要授权时提交了 PKCE 参数，IAM 就会校验 S256，兑换时须提交对应的 `code_verifier`。未绑定 PKCE 的 Code 不接受 `code_verifier`。

Confidential Client 的 Code 兑换、刷新、撤销和内省按 Client 与 IP 共用认证失败配额。默认在 60 秒内失败 5 次后，后续请求返回 `429 temporarily_unavailable`。按 `Retry-After` 指示的秒数等待后重试。成功请求会清零计数。可信代理配置见 [OIDC 入口配置](../releases/authentication-and-session.md#oidc-入口配置)。

## 最小接入示例

以下示例使用已登记 `https://app.example.com/callback` 与 `openid profile` 的 Confidential Client。端点均取自同一 issuer 的 Discovery。

1. **发起授权跳转**。生成随机 `state`、`nonce` 与 PKCE `code_verifier`。`code_challenge = Base64URL(SHA-256(verifier))`，固定 43 个字符并省略填充。`state` 和 `nonce` 可省略，传入时须非空白且无控制字符。IAM 原样回传有效的 `state`。

```http
GET {authorization_endpoint}?response_type=code&client_id=tender&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback&scope=openid%20profile&state={state}&nonce={nonce}&code_challenge={code_challenge}&code_challenge_method=S256
```

2. **回调校验与兑换 Code**。核对 `state` 与 `iss` 后，由业务后端原样提交一次性授权码。IAM 只接受以 `ac_` 开头的 46 字符不透明 Code。收到旧版三段式 Code 时，重新发起授权。使用 Basic 时，分别对 `client_id` 和 SSO Secret 作表单 URL 编码，再用冒号连接并作 Base64 编码。若表单也有 `client_id`，须与 Basic 一致。

```http
POST {token_endpoint}
Authorization: Basic {base64(formEncode(client_id):formEncode(ssoSecret))}
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code&code={encoded_code}&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback&code_verifier={encoded_verifier}
```

成功时直接返回标准 OAuth JSON。`expires_in` 以实际值为准。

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
- **原生 Public Client**。授权回调支持环回动态端口。登记不带端口的 `http://127.0.0.1/callback` 或 `http://[::1]/callback` 后，授权请求可填入监听端口，取值为 1 至 65535。其余部分须与登记值一致。兑换时须传回授权实际使用的 `redirect_uri`，包括端口。退出回调始终要求精确匹配，环回端口也须一致。授权和退出均可登记反向域名私有 Scheme，如 `com.example.app:/callback`，按完整地址匹配。参见 [RFC 8252 § 7](https://www.rfc-editor.org/rfc/rfc8252#section-7)。
- **响应模式**。支持 `query`、`fragment` 和 `form_post`。IAM 对 `form_post` 字段执行 HTML 转义，并向登记的回调地址自动提交表单。禁用脚本时，用户可点击**继续**。响应带 `Cache-Control: no-store` 和 `Referrer-Policy: no-referrer`。页面的 CSP 仅通过 SHA-256 哈希放行固定样式和自动提交脚本，并限制表单提交目标。
- **错误响应**。验证 Client 和回调地址后，IAM 按响应模式回传授权参数错误。重复的 `client_id` 或 `redirect_uri` 在本地报错。重复的 `state` 不回传，重复的 `response_mode` 使用 `query`。本地错误默认返回 JSON。授权、续接和退出请求的 `Accept` 优先接受 `text/html` 时，IAM 返回相同状态码的 HTML 错误页。
- **语言选择**。授权和退出请求可传一次 `ui_locales`，用空格分隔语言标签，例如 `en-GB zh-CN`。IAM 按顺序选取首个中文或英文标签，交互登录后仍沿用授权请求的偏好。无匹配时按当前请求 `Accept-Language` 的权重选择，忽略 `q=0`，默认简体中文。错误页、表单回传页、退出确认页和退出结果页支持中英文。协议错误码和回调参数保持原值。
- **应用准入拒绝**。开启准入策略且不匹配时按响应模式返回 `access_denied`、`iss` 和可选 `state`。交互式流程同时提供 `error_uri`。验证其 origin 属于预期 issuer、路径为 `/portal/application-access-denied` 后，可引导用户查看提示。`prompt=none` 省略 `error_uri`。收到 `temporarily_unavailable` 时稍后重试。准入失败只中断本次新授权。

## 授权请求与重认证

- `response_type` 只支持 `code`。缺失或为空时返回 `invalid_request`，传入其他值时返回 `unsupported_response_type`。
- `prompt` 接受空格分隔的值。`none` 须单独使用，否则返回 `invalid_request`。未使用 `none` 时，IAM 忽略未知扩展值。包含 `consent` 时返回 `consent_required`，包含 `select_account` 时返回 `account_selection_required`。
- `max_age` 使用十进制非负安全整数表示允许距上次认证的秒数。`0` 要求重新认证。正数须以 `1`–`9` 开头，只含数字，最大为 `9007199254740991`。空值、前导零、符号、小数、指数和空白均无效。
- `prompt=login` 或 `max_age=0` 要求用户在本次授权中完成认证。普通请求可复用另一标签页建立的有效会话。IAM 在等待期间和应用准入后、发码前都检查正数 `max_age`。IAM 验证 `id_token_hint` 的签名和 issuer，并在发码前再次核对其中的 `sub`。静默请求 `prompt=none` 需要登录时直接返回 `login_required`。
- 登录页按浏览器绑定的短期句柄 `oidcReturn` 记录认证结果。认证后只能用对应根会话续接一次。标签页共享根登录。同账号且访问上下文相同时重新认证会保留其他应用会话。换号会创建新根并尽力撤销旧根。若登录期间换号或原请求已失效，RP 应重新发起授权。见[登录与应用会话](../features/login-and-session.md#登录与应用会话)。
- RP 只处理登记地址收到的授权响应。OA、微信登录恢复时，IAM 使用一次性句柄关联应用、回调和 `state`。根会话凭据保留在 Cookie 中。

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
- **ID Token**。签发时固定 `iss`、`aud`、`sub`、`iat`、`exp` 与 `auth_time`。根会话记录了认证方式时，`amr` 为认证方式的数组。`nonce` 和资料声明取决于授权请求与实际披露范围。ID Token 省略自定义属性、任职和角色。重新授权和重认证均不延长旧 Token 的有效期。
- **会话标识**。新根会话的 ID Token 包含不透明的 `sid`，格式为 `sid_` 加 43 个 Base64URL 字符。它在同一根会话、issuer 和 Client 下保持稳定，刷新后不变。任一项改变就会得到不同的值。`sid` 不暴露内部会话 ID，不能用作用户标识。升级前缺少会话种子的根会话可能不返回 `sid`。

升级时，IAM 为原先允许 `profile` 的 Client 在 `allowedScopes` 中追加 `iam:custom_attributes`。需要用户属性的应用须在授权请求中显式加入该 scope 并重新授权。旧 Access Token 和 Refresh Token 不会自动获得新增范围。

## 在线刷新

为 Client 开启 `refreshToken.enabled` 后，Code 兑换会返回 `refresh_token`。向同一 issuer 的 Token 端点发送 form 请求，沿用登记的 Client 认证方式。以下请求适用于 Public Client。

```http
POST {token_endpoint}
Content-Type: application/x-www-form-urlencoded

grant_type=refresh_token&client_id={client_id}&refresh_token={refresh_token}&scope=openid
```

- **Scope**。省略 `scope` 时继承该授权最初授予的范围与 Client 当前允许范围的交集。显式填写时只能选择该交集的非空子集，可以省略 `openid`。空集或超出范围时返回 `invalid_scope`。单次刷新缩小 Access Token 的 scope 不会永久缩减 Refresh Token 原本获授的 scope（参见 [RFC 6749 §6](https://www.rfc-editor.org/rfc/rfc6749#section-6)），如需超出原授权的新 scope 仍须重新授权。
- **响应**。成功后用响应中的新 `refresh_token` 替换旧值。IAM 按刷新后的 scope 签发 Access Token。只有包含 `openid` 时才返回 RS256 ID Token。例如，原授权为 `openid profile`，本次仅请求 `profile`，响应会省略 `id_token`。刷新签发的 ID Token 保留 `iss`、`aud`、`sub` 和已有的 `sid`，使用新 `iat`，省略 `nonce`，`auth_time` 与 `amr` 保留原授权的认证时间与方式。使用 JWKS 验证签名并核对 issuer、audience 和期限。参见 [OIDC Core 12.2](https://openid.net/specs/openid-connect-core-1_0.html#RefreshTokenResponse)。
- **重试与重放**。默认 5 秒内（且不超过新 Access Token 过期时间）可用上一代令牌按相同 scope 重试并取得原响应，前提是后继令牌尚未使用。超出宽限或在后继令牌使用后再提交已消费的令牌，IAM 返回 `invalid_grant` 并撤销整个令牌族，该族签发的全部 Access Token 随之失效。未绑定发送者的 Public Client 共用该可配置宽限以规避多标签页并发误杀。如需严格零宽限重放检测，可将 `IAM_SSO_API_REFRESH_TOKEN_GRACE_WINDOW_MS` 设为 `0`。根会话失效后须重新登录。
- **暂态失败**。维护期间返回 `503`（`temporarily_unavailable`）与 `Retry-After`，令牌保持原有效期。达到客户端认证失败配额时返回 `429 temporarily_unavailable` 与 `Retry-After`。

## 撤销与内省

从 Discovery 读取端点与允许的认证方式。两个端点均接收 `POST` 表单，参数 `token` 必填且只能出现一次。可选的 `token_type_hint` 取 `access_token` 或 `refresh_token`。IAM 忽略未知或与实际类型不符的提示。两个端点只处理当前 Client 从当前 issuer 取得的令牌。

| 操作 | 使用方式                                                                                            | 结果                                                                                                                                                                                                                      |
| ---- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 撤销 | Public 与 Confidential Client 均可向 `revocation_endpoint` 提交令牌，沿用令牌端点的认证方式。       | 撤销 Access Token 只影响该令牌。撤销 Refresh Token 会撤销整个令牌族及其派生的 Access Token。成功时返回空的 `200`，未知、已撤销或不属于本应用和 issuer 的令牌也返回空的 `200`。                                            |
| 内省 | 仅 Confidential Client 可从服务端调用 `introspection_endpoint`，使用已登记的 Basic 或表单密钥认证。 | 有效令牌返回 `active: true` 以及 `iss`、`sub`、`client_id`、`aud`、`scope`、`iat`、`exp`、`token_type`、`jti`。无效、已使用或不属于本应用和 issuer 的令牌仅返回 `{"active":false}`。查询旧 Refresh Token 不触发重放撤销。 |

撤销令牌不会退出浏览器的 IAM 根会话。需要退出当前浏览器时，使用 `end_session_endpoint`。

## HTTP、CORS 与兑换失败

- **客户端认证**。令牌、撤销和内省端点的错误返回标准 OAuth JSON 和 `Cache-Control: no-store`。Basic 认证失败、`Authorization` 请求头无效或内省缺少客户端认证时返回 `401 invalid_client` 和 Basic `WWW-Authenticate`。表单密钥错误或令牌端点拒绝 `none` 时返回 `400 invalid_client`。混用两种认证方式返回 `400 invalid_request`。
- **UserInfo**。支持 `GET` 和 `POST`。凭据通过 `Authorization: Bearer` 或 `POST` 表单的单个 `access_token` 发送。混用凭据或通过 query 传递令牌会被拒绝。缺少凭据时返回空的 `401` 以及仅含 `realm` 的 Bearer 质询。令牌失效时返回 `401 invalid_token`。协议错误的 `400`、`401` 和 `403` 响应带 Bearer `WWW-Authenticate`。
- **暂不可用**。依赖故障时返回 `503` 和 `Retry-After`。Client 维护中，令牌、UserInfo、撤销和内省请求返回 `503 temporarily_unavailable`，保留会话。Discovery、JWKS 和 IAM 退出仍可用。
- **跨域读取**。Discovery 和 JWKS 返回 `Access-Control-Allow-Origin: *`。令牌和撤销端点仅向 Public Client 已登记的 HTTP(S) 回调 origin 放行。UserInfo 按两类 Client 当前登记的 HTTP(S) 回调 origin 放行。这三个端点的预检返回 `204`，实际响应仍检查 Client 和 origin。未登记的 origin 无法跨域读取结果。内省不开放跨域读取。授权端点通过浏览器导航访问。
- **兑换失败**。Public 与 Confidential Client 使用相同规则。认证、维护状态和请求参数格式在消费前检查。Code 消费后若校验失败，须重新授权。检测到 Code 重放时，IAM 撤销该 Code 签发的 Access Token 及其 Refresh Token 族。消费 Code 后签发失败时，IAM 回滚本次签发并保留原 `ClientSession`。兑换结果未知时，弃用旧 Code 并重新授权。见 [ADR-0035](../adr/0035-unify-user-and-client-session-lifecycles.md#一次消费失败撤销与直接-token-定位)。

## 退出确认与取消

通过 Discovery 的 `end_session_endpoint` 发起 `GET` 或表单 `POST` 请求。建议在当前浏览器提交该次登录取得的 `id_token_hint`。IAM 验证签名、issuer 和客户端，允许已过期的 ID Token，拒绝空值。若同时提供 `client_id`，须与 hint 的受众一致。提供 `post_logout_redirect_uri` 时，须用合法的 hint 或 `client_id` 标识应用，回跳地址须与登记值精确匹配。

| 当前浏览器的根会话                                                       | IAM 的处理                                                                                                                           |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| 有效，hint 的 `sub` 和 `sid` 都匹配                                      | 立即终止当前根会话，清除 `global_session`，直接返回 `303`。无需确认，维护期间同样生效。                                              |
| 有效，未传 hint、旧 hint 缺少 `sid`，或同一用户的 `sid` 属于另一个根会话 | 返回 `200` 确认页。确认时再次核对 hint 的主体，终止提交时的当前根会话。取消时保留登录并以 `303` 跳转 `/oidc/session/end/cancelled`。 |
| 有效，hint 的 `sub` 与当前用户不同                                       | 返回 `400 invalid_request`，两个用户的会话均保留。                                                                                   |
| 无有效根会话                                                             | 校验请求后直接返回 `303`。                                                                                                           |

退出完成后，IAM 跳转到已验证的 `post_logout_redirect_uri`，并原样回传提供的 `state`。未指定回跳地址时跳转 `/oidc/session/end/success`。终止根会话会使其派生的 Access Token 和 Refresh Token 失效，同一用户的其他根会话不受影响。遇到依赖故障时，IAM 保留原 Cookie，接入方应按退出未确认处理。

参见 [RP-Initiated Logout](https://openid.net/specs/openid-connect-rpinitiated-1_0.html) 和 [OIDC 签名密钥轮换](../releases/authentication-and-session.md#oidc-签名密钥轮换)。

## Back-Channel Logout 1.0

Discovery 的 `backchannel_logout_supported` 和 `backchannel_logout_session_supported` 均为 `true`。接入 [OpenID Connect Back-Channel Logout 1.0](https://openid.net/specs/openid-connect-backchannel-1_0.html) 时，在管理后台的 OIDC 配置中登记服务端回调 `backchannelLogoutUri`。生产环境请使用 HTTPS。地址不能包含用户凭据、通配符或片段。浏览器退出回跳仍使用 `postLogoutRedirectUris`。

如需精确退出单次会话，将 `backchannelLogoutSessionRequired` 设为 `true`，在登录时保存 ID Token 中的 `iss`、`aud`、`sub` 和 `sid` 与本地会话的对应关系。IAM 有会话标识时会发送 `sid`。没有标识的旧会话在要求 `sid` 时跳过投递，否则可仅凭 `sub` 通知。

### 接收与校验

Worker 向回调地址发送 `POST`，正文为 `application/x-www-form-urlencoded` 表单，字段为 `logout_token`。接收端无需浏览器 Cookie。

Logout Token 有效期为 120 秒。签发时间 `iat` 和到期时间 `exp` 均为 Unix 时间戳，单位为秒。IAM 按 `exp = iat + 120` 签发。

1. 只信任已配置的 issuer。从对应 Discovery 的 `jwks_uri` 获取公钥，按 `kid` 选取密钥，校验 RS256 签名及头部 `typ` 为 `logout+jwt`。
2. 要求 `iat` 和 `exp` 都是整数，且 `exp > iat`。缺少 `exp` 或当前时间已达到或超过 `exp` 时，拒绝令牌。
3. 核对 `iss`、本应用的 `aud`、`sub` 和唯一标识 `jti`。要求 `events` 包含 `"http://schemas.openid.net/event/backchannel-logout": {}`，拒绝带 `nonce` 的令牌。不要将 Logout Token 用作 `id_token_hint`。
4. 有 `sid` 时，仅清除该 issuer 和应用下与主体、会话均匹配的本地登录。允许缺少 `sid` 时，按该 issuer、应用与 `sub` 清除会话。重复通知或会话已清除时也返回 `200` 或 `204`。无效令牌返回 `400`。

以下 Node.js 示例使用 `jose`。用已配置的 `issuer` 和 `clientId` 验签，`jwksUri` 取自该 issuer 的 Discovery。`jwtVerify` 通过 `requiredClaims` 要求提供 `exp`，并在当前时间达到 `exp` 时拒绝令牌。

```js
import assert from "node:assert/strict";
import { createRemoteJWKSet, jwtVerify } from "jose";

const jwks = createRemoteJWKSet(new URL(jwksUri));

async function verifyLogoutToken(logoutToken) {
  const { payload } = await jwtVerify(logoutToken, jwks, {
    issuer,
    audience: clientId,
    algorithms: ["RS256"],
    typ: "logout+jwt",
    requiredClaims: ["iat", "exp", "sub", "jti", "events"],
  });
  const { iat, exp, sub, sid, jti, events } = payload;
  assert(Number.isSafeInteger(iat) && Number.isSafeInteger(exp) && exp > iat);
  assert(typeof sub === "string" && sub.length > 0);
  assert(typeof jti === "string" && jti.length > 0);
  if (sid !== undefined) assert(typeof sid === "string" && sid.length > 0);
  assert.deepEqual(events?.["http://schemas.openid.net/event/backchannel-logout"], {});
  assert(!Object.hasOwn(payload, "nonce"));
  return payload;
}
```

### 触发与重试

OIDC 或 Custom SSO 退出根会话、切换账号、管理员强制下线、停用或删除用户、重置密码和删除应用时，IAM 会为受影响的有效 OIDC 会话按 issuer 登记通知。撤销会话与写入投递记录在同一事务内完成。浏览器退出无需等待 RP 响应。自然过期或单独撤销令牌不会触发通知。

Worker 每次发送前检查目标地址和全部 DNS 解析结果，固定连接地址，不跟随重定向。默认禁止回环和私网，始终拒绝链路本地等受限地址。目标被策略拒绝或 RP 返回 `400` 时停止投递。超时、网络错误和其他非成功响应会依次等待 1、5、15、60、300 秒，最多尝试 6 次。每次重试都生成新的 `jti`，按本次签发时间重新计算 `iat` 和 `exp`。接收端应按会话幂等处理。部署参数见 [Worker 配置](../releases/authentication-and-session.md#退出通知-worker)。
