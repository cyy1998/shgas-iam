# 第三方 Custom SSO 接入指南

按[接入通用约定](shared-conventions.md)准备 Client，登记回调地址并获取 SSO Secret。完整请求、响应 Schema 与错误码见受控非生产环境的 SSO API OpenAPI。标准协议接入见 [OIDC 接入指南](oidc.md)。

## 选择接入方式

| 接入方式                        | 谁接收 Code 并调用 `POST /sso/token` | 谁建立本地会话                               |
| ------------------------------- | ------------------------------------ | -------------------------------------------- |
| [业务后端](#业务后端兑换)       | 业务后端                             | 业务后端管理会话与 Cookie                    |
| [APISIX 网关](#apisix-网关回调) | `iam-sso-callback` 插件              | 插件在业务域写入局部 Cookie 并重定向到落地页 |

本文中的 `UserSession` 指 IAM 根登录，`ClientSession` 指该根登录与单个应用之间的应用会话；业务自建的本地会话由业务自行管理。

## 发现、端点与 Client 配置

`{IAM_ORIGIN}` 为实际访问入口（如 `https://iam.example.com`）。先请求 `GET {IAM_ORIGIN}/sso/.well-known/authentication-configuration` 获取 `authorizationEndpoint`、`tokenRefreshEndpoint`、`logoutEndpoint`、`thirdPartyOAEndpoint`（多入口部署时各入口各自发现）。

| 端点                     | 方法与用途                                                               |
| ------------------------ | ------------------------------------------------------------------------ |
| `/sso/authorize`         | `GET`，发起授权。                                                        |
| `/sso/token`             | `POST`，凭 SSO Secret 用 Code 换取 Token、主体信息与可选的 `state`。     |
| `/sso/token/refresh`     | `POST`，凭 SSO Secret 和 Refresh Token 换取新的 `sid` 与 Refresh Token。 |
| `/api/iam/sso/user-info` | `GET`，按当前 Client 披露配置读取主体。                                  |
| `/api/iam/sso/authz`     | `GET`，反向代理鉴权与最小用户 Header。                                   |
| `/sso/logout`            | `GET`，退出 IAM 登录及其关联在线访问。                                   |

管理员为已启用且未删除的 Client 保存 `callbackEndpoints`、`validRedirectUrls` 和 `subjectClaims`，然后开启 Custom SSO。披露字段须包含 `subjectIdentifier`。在[管理后台](admin.md#凭据获取与轮换)签发时保存该 Client 的 SSO Secret，仅交付实际调用兑换端点的服务。

## Client Code 与地址编码

`clientCode` 用于 Basic username、`Client` Header 或局部 Cookie 名时，按 UTF-8 与 RFC 3986 URI component 编码为 `transportClientCode`（字母、数字及 `. _ ~ -` 原样保留，其余字节转 `%HH`）：

| 原值              | `transportClientCode`                           |
| ----------------- | ----------------------------------------------- |
| `legacy:client`   | `legacy%3Aclient`                               |
| `legacy/client`   | `legacy%2Fclient`                               |
| `中文客户端`      | `%E4%B8%AD%E6%96%87%E5%AE%A2%E6%88%B7%E7%AB%AF` |
| `legacy%3Aclient` | `legacy%253Aclient`                             |

64 字符上限按原值 Unicode code point 计数。构建 query 参数时将原值交给 `URLSearchParams`，避免双重编码。

`callbackEndpoints` 至少登记一个接收 Code 的完整 HTTP 或 HTTPS 地址。回调地址可以含固定 query，须省略通配符、fragment 和 URL 凭据。`redirectUrl` 是登录后的最终落地地址，按 `validRedirectUrls` 校验。允许列表按协议、主机、端口与路径段匹配，一级子域 `*` 或末尾 `/*` 允许实际 query。登记项含 fragment 时精确匹配，否则允许原 fragment。兑换时须保留完整原 fragment。

## 发起授权

```text
{IAM_ORIGIN}/sso/authorize?client=tender&redirectUrl=https%3A%2F%2Fbiz.example.com%2F&state=opaque-state
```

`client` 和 `redirectUrl` 必填。`state` 和 `callbackUrl` 可选。提供 `callbackUrl` 时，IAM 按规范化后的完整地址匹配登记项。省略时，IAM 使用唯一登记项。登记多项时，IAM 选择与 `redirectUrl` 同 origin 的唯一地址。匹配失败或有多个候选时返回 `400`。origin 由协议、主机和端口组成。

有效 `global_session` 满足请求的认证要求时直接授权。若目标应用开启准入策略，交互请求不匹配时跳往当前入口「无权限访问应用」页。暂态无法判断时返回 `503` 与 `Retry-After` 并保留既有会话。

- `prompt=login` 要求重新验证身份。`max_age` 指定允许距上次认证的秒数，使用无前导零的十进制非负安全整数。`0` 要求重新认证。超过 `max_age` 时进入统一登录页。同用户且访问上下文相同时刷新原根会话的 `authTime` 与 `amr`，保留 `global_session`、到期时间及其他应用会话。换号会新建根会话并尽力撤销旧根。
- `prompt=none` 下，IAM 将明确的失败结果通过 `302` 送达已校验的 `redirectUrl`，并回传请求中的 `state`（如有）。会话无效或 `max_age` 要求重新认证时返回 `error=login_required`，准入不匹配时返回 `error=access_denied`。`callbackEndpoint` 继续接收带 Code 的成功回调，既有 `iam-sso-callback` 插件可处理该格式。
- 业务后端可为单次授权启用 PKCE。生成并保留 `code_verifier`，同时在授权请求中传 `code_challenge=Base64URL(SHA-256(verifier))`（无填充）及 `code_challenge_method=S256`。缺少其中一个参数、challenge 格式无效或使用其他方法时返回 `400`。使用 APISIX 的应用可通过[网关登录路由](#apisix-网关回调)生成并保存 verifier。

需要登录时，IAM 将原授权参数保存在服务端，并将浏览器重定向到 `/portal/login?ssoReturn=…`。统一登录页用该句柄检查登录状态，并在认证后访问 `GET /sso/resume?ssoReturn=…`。接入方始终从 `/sso/authorize` 发起授权。

普通请求可复用另一标签页建立的有效登录。正数 `max_age` 在等待期间和应用准入后仍然生效。`prompt=login` 或 `max_age=0` 要求当前请求独立完成认证。即使另一标签页刚刷新了同一根会话，用户仍须在当前页登录。

密码或短信验证成功后，IAM 将当前授权请求绑定到本次认证的根会话。企微扫码时，IAM 在原桌面浏览器领取结果时完成绑定。只有该根会话可以续接，且只能续接一次。手机补绑可跳过。如果用户在另一页换号、根会话失效或句柄已过期，应返回应用重新发起授权。网关回调和业务回调的接入方式保持不变。

IAM 只接受以 `ac_` 开头的 46 字符一次性 Code。应用应原样提交 Code。收到旧版三段式 Code 时，重新发起授权。`UserSession` 期限固定。Token 响应的 `ttl`（秒）取协议 TTL、`UserSession` 剩余期限与 `ClientSession` 剩余期限的最小值。`/sso/authorize` 忽略查询参数中的 `token`。

## 业务后端兑换

IAM 跳转到所选的回调地址，附带 `code`、`client`、`redirectUrl` 及可选 `state`。从回调读取 `code` 和 `redirectUrl`，由业务后端提交以下请求。

```http
POST {IAM_ORIGIN}/sso/token
Authorization: Basic {base64(transportClientCode:ssoSecret)}
Content-Type: application/x-www-form-urlencoded

code={urlencoded_code}&redirect_uri={urlencoded_original_redirect_url}
```

已启用 PKCE 的 Code 须在同一个 form body 中传 `code_verifier`。未启用 PKCE 时省略该字段。PKCE 与 SSO Secret 认证同时生效。兑换接受 form body 与 Basic 认证，拒绝 query、JSON、Bearer client auth、预检及重复或未知参数。成功响应沿用 Wire v5。

```json
{
  "code": 200,
  "message": "success",
  "data": {
    "sid": "opaque-custom-token",
    "ttl": 300,
    "state": "opaque-state",
    "subject": {
      "version": 5,
      "subjectIdentifier": "00000000-0000-4000-8000-000000001001",
      "profile": { "username": "138550", "name": "张三", "customAttributes": { "office_location": "二楼" } }
    }
  }
}
```

`data.state` 是 IAM 在授权时绑定到 Code 的值。授权省略 `state` 时，响应也省略该字段。应用若用 `state` 关联登录请求，应以 `data.state` 与发起授权前保存的值核对。

Client 启用 `refreshToken.enabled` 后，`POST /sso/token` 的 `data` 还包含 `refreshToken` 和 `refreshTtl`（秒）。直连兑换端点时，由业务后端保存 Refresh Token 和 SSO Secret。

`data.subject` 与应用 UserInfo 的 `data` 结构一致。业务后端保存 `sid`、建立本地 HttpOnly Cookie 并跳回 `redirectUrl`。

`subjectClaims` 分别控制基础资料、用户自定义属性、任职与角色。自定义属性以稳定编码为键，省略空值与空对象。

- 只选 `subjectIdentifier` 时返回 `version: 5` 和 `subjectIdentifier`，省略整个 `profile`。
- 加选 `profile:custom_attributes` 时，`profile.customAttributes` 包含已发布的用户属性。
- 加选 `profile:employments` 时，任职中的 `organization`、`position` 和 `responsibilities[].targetOrganization` 各自携带 `customAttributes`。此项独立于用户属性。

升级时，IAM 为已有的非 `iam` Custom SSO Client 追加 `profile:custom_attributes`。新 Client 按需勾选该字段。

Basic 客户端认证缺失或凭据无效时返回 `401`（`SSO.INVALID_CLIENT`）与 `WWW-Authenticate: Basic realm="Custom SSO"`；认证通过后若应用被禁用或协议不匹配，则返回 `400` 且不计入认证失败限流。首次客户端认证失败开启 60 秒固定窗口。相同 Client Code 和来源 IP 在窗口内累计 5 次失败后，后续请求返回 `429`（`SSO.CLIENT_AUTH_RATE_LIMITED`）与 `Retry-After`（剩余等待秒数）。拦截发生在兑换之前，授权码和应用会话仍可用。修正凭据后，等到 `Retry-After` 指定的时间再提交仍有效的 Code。成功兑换或刷新会清除该 Client Code 和来源 IP 的失败记录。

IAM 在消费前检查凭据、应用状态和参数格式。消费 Code 的事务会核对原会话归属、确认 `redirect_uri` 与原落地地址完全一致，并检查原回调是否仍在当前登记列表内。Code 已消费或消费结果未知时，弃用旧 Code 并重新授权。

识别到 Code 重放时，IAM 撤销该 Code 签发的 Token 和关联刷新令牌族。消费 Code 后签发失败，IAM 回滚本次签发，保留原应用会话。请重新授权。

可选响应头 `X-IAM-Code-Consumption` 表示消费结果。`X-IAM-Token-Compensation` 表示 Token 补偿或重放撤销的结果。

## 在线刷新

由业务后端请求同一入口发现的 `tokenRefreshEndpoint`。开启刷新由各 Client 决定。使用 APISIX 的应用可由浏览器向[网关刷新路由](#apisix-网关回调)发起 POST。

```http
POST {IAM_ORIGIN}/sso/token/refresh
Authorization: Basic {base64(transportClientCode:ssoSecret)}
Content-Type: application/x-www-form-urlencoded

refresh_token={urlencoded_refresh_token}
```

- 成功响应的 `data` 包含新的 `sid`、`ttl`、`refreshToken` 和 `refreshTtl`。用这组凭据替换旧值。UserInfo、`authz` 和退出入口只接受相应的会话凭据。
- 默认 5 秒内可重试同一 Refresh Token 并取回原响应，前提是后继令牌尚未使用。宽限结束后检测到重放时，IAM 返回 `401` 并撤销令牌族，该族签发的全部 `sid` 随之失效。遇到明确失效时重新授权。
- 刷新与 Code 兑换共享 Client Code 和来源 IP 的认证失败限流，并保持一致的认证错误语义：Basic 认证失败返回 `401` 与 `WWW-Authenticate`，认证限流返回 `429`，维护返回 `503`（均带 `Retry-After`），认证后禁用或协议不匹配返回 `400` 且不计入限流。限流及维护检查发生在令牌消费前，成功刷新同样清除共享失败记录。
- 响应带 `Cache-Control: no-store`。刷新失败时可读取 `X-IAM-Refresh-Outcome` 判断消费结果，`X-IAM-Token-Compensation` 报告补偿或重放撤销结果。

## APISIX 网关回调

在登记的回调地址发布 `iam-sso-callback` 终止路由，配置 Client Code、SSO Secret 和对应入口的 `/sso/token` 上游端点。IAM 已移除自身的 `GET /sso/callback`。路由配置见[网关接入](gateway.md#发布-custom-sso-回调)。

`client_secret` 必须用 `${VAR}` 引用私有发布变量。兑换请求的 `X-Real-IP` 和 `X-Forwarded-For` 均取 APISIX 的 `ngx.var.remote_addr`。

插件完成兑换后写入业务域 host-only Cookie `local_{transportClientCode}_session`，设置 `HttpOnly`、`SameSite=Lax`、`Path=/` 和按 `ttl` 计算的期限。HTTPS 部署应确保 Cookie 带 `Secure`。插件返回 `302` 到原落地地址。插件移除 `redirectUrl` 中已有的 `state`，仅用兑换响应的 `data.state` 写入新值。开启 `append_token_query` 时，插件也以兑换得到的 `sid` 写入 `token`，替换已有同名参数。插件返回兑换错误时，回到应用重新授权。

**S256 PKCE**。发布 `mode: login` 的 GET 终止路由，在登录和回调路由上同时启用 `pkce_enabled`。浏览器先访问应用的登录路由并传入 `redirectUrl`。插件生成 challenge，按授权事务将 verifier 保存到短期 HttpOnly Cookie `local_{transportClientCode}_pkce_{tx}`，再跳转到 IAM 授权入口（调用方省略 `state` 时，插件会生成内部事务句柄并在回调重定向落地地址前剥离）。同一应用的多个并发登录标签页互不覆盖。回调路由按回调 `state` 读取对应 Cookie 并与 Code 一起兑换，仅在兑换成功或返回非 429 的 4xx 时清理该事务的 verifier Cookie。两条路由使用相同的 `pkce_cookie_path`，建议设为回调路由的 URI。

**在线刷新**。在 Client 启用 `refreshToken.enabled`，在回调路由显式设置 `refresh_token_cookie: true` 并配置非根路径的 `refresh_cookie_path`，同时发布 `mode: refresh` 的 POST 终止路由。既有回调路由默认不写 Refresh Token Cookie，避免将其发往同主机其他业务接口。回调和刷新使用相同的非根 `refresh_cookie_path`，建议设为刷新路由的 URI。浏览器从应用同 origin 发送 POST，Cookie `local_{transportClientCode}_refresh` 随请求发送。成功时网关轮换会话和刷新 Cookie，响应体的 `data` 仅包含 `ttl` 和 `refreshTtl`。

刷新返回 401 时重新发起授权。IAM 确认刷新失败并返回 401 时，网关同时清除会话和刷新 Cookie。收到 429 或 503 时保留当前 Cookie，按 `Retry-After` 等待。网关拒绝浏览器跨站刷新，并校验存在的 `Origin`。路径配置见[启用 PKCE 或在线刷新](gateway.md#启用-pkce-或在线刷新)。

## 用户信息与 Gateway 鉴权

```http
GET {IAM_ORIGIN}/api/iam/sso/user-info
Client: {transportClientCode}
Authorization: {sid}
```

`Authorization` 直接传 `sid`（不加 `Bearer` 前缀），服务端优先读取局部 Cookie。`Client: iam` 专用于 IAM 根登录态（须用 `global_session` 或根 Token）。根会话和应用会话的 UserInfo 均按对应 Client 当前的 `subjectClaims` 读取已发布资料。旧有效 Token 同样适用新配置，资料发布存在异步延迟。

反向代理鉴权（`Client` 与 `X-Forwarded-Uri` 必填，优先局部 Cookie）：

```http
GET {IAM_ORIGIN}/api/iam/sso/authz
Client: {transportClientCode}
Authorization: {sid}
X-Forwarded-Uri: /business/path
```

成功时，响应 `data` 与 `X-User-Info` Header 返回相同的 Base64 编码 JSON。除版本和 `subjectIdentifier` 外，只有获准披露的 `username` 和 `name` 可进入该响应。即使已配置用户属性，`/sso/authz` 也不会返回 `customAttributes`。业务接口的授权由应用负责。

```json
{ "version": 1, "subjectIdentifier": "00000000-0000-4000-8000-000000001001", "username": "138550", "name": "张三" }
```

| 状态 / 场景                                                | 接入方处理                                                                       |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `400`：Header/编码非法，或应用未启用 SSO / 协议不匹配      | 修正请求或应用配置，勿当作 Token 过期；不清理 Cookie 或撤销应用会话。            |
| `401`：Token、IAM 登录、应用会话或账号明确失效             | 清理业务本地会话并重新发起授权；来自 Cookie 且明确失效时由 IAM 清理对应 Cookie。 |
| `503`（`AUTH.MAINTENANCE`）及 `Retry-After`：应用维护中    | 在线 UserInfo / `authz` 保留 Cookie，稍后重试原请求。                            |
| `503` 及 `Retry-After`：配置缓存、账号状态或资料暂不可确认 | 保留当前有效凭据稍后重试；若发生在 Code 兑换阶段，仍须弃用旧 Code 重新授权。     |

## 第三方可信登录：OA 与微信

OA 可信登录入口中，路径 `sourceClientCode` 表示发起认证的源系统（取其 Internal API Secret，不检查源 Client 启用/删除状态），query `client` 表示目标业务系统（校验目标 Client 配置与 `redirectUrl`）：

```http
GET {IAM_ORIGIN}/sso/thirdparty/{sourceClientCode}?loginid={username}&ts={timestamp_ms}&token={signature}&client={targetClientCode}&redirectUrl={encoded_url}
```

要求用户为 `active` 且 `Formal` 正式员工；生产校验毫秒时间偏差严格小于 5 分钟。签名为 `Base64(SM3(loginid + "|" + ts + "|" + clientSecret + clientSecret))`（对 SM3 原始字节做 Base64，不可编码十六进制文本）：

```ts
import { sm3 } from "sm-crypto";

const ts = String(Date.now());
const digest = sm3(`${loginid}|${ts}|${clientSecret}${clientSecret}`);
const token = Buffer.from(digest, "hex").toString("base64");
const url = new URL(`/sso/thirdparty/${encodeURIComponent(sourceClientCode)}`, iamOrigin);
url.searchParams.set("loginid", loginid);
url.searchParams.set("ts", ts);
url.searchParams.set("token", token);
url.searchParams.set("client", targetClientCode);
url.searchParams.set("redirectUrl", "https://biz.example.com/");
return redirect(url.toString());
```

当前浏览器已有同一用户的有效 IAM 登录时，OA 复用原会话。用户不同时，OA 先退出原会话再新建。微信入口 `GET /sso/third-party/wx` 使用微信 `code` 查找已绑定本企业 `wxId` 的 `active` 用户（无 `Formal` 限制），每次均创建新 IAM 登录。

两个入口在新建会话时写入 `global_session` Cookie（`HttpOnly`、`SameSite=Lax`、`Path=/`，`Secure` 取决于部署配置）。登录成功后，IAM 通过 `302` 跳转到 `/sso/authorize`，携带 `client`、`redirectUrl`、一次性 `resumeHandle` 和原请求中的 `state`（如有）。跳转 URL 不含根会话令牌。`resumeHandle` 仅对原应用、落地地址和 `state` 有效，60 秒后过期。代理和日志须对该参数脱敏。

## 退出与接入方责任

浏览器跳转 `/sso/logout?redirectUrl={encoded_after_logout_url}`（优先 `global_session`，兼容 `token` 参数）终止当前 IAM 根登录（无后台退出通知）。省略或留空 `redirectUrl` 时跳转统一登录页。IAM 接受根相对路径和当前入口受管 IAM origin 下的地址。外部地址须匹配开启 SSO、未删除且处于启用或维护状态的应用登记项。Custom SSO 匹配已登记的 `validRedirectUrls`，OIDC 精确匹配 `postLogoutRedirectUris`。提供非空 `client` 时仅核对该应用，省略或留空时核对符合条件的全部应用。目标非法或未登记时，IAM 返回 `400` 并保留当前会话。

自行建立会话的业务后端应先清本地会话与 Cookie，再跳转到 IAM 退出。将 `sid` 保存在服务端。状态维护与代理核验见[登录与会话运维](../releases/authentication-and-session.md)与[网关管理](../releases/apisix-gateway-release.md)。
