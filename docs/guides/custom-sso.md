# 第三方 Custom SSO 接入指南

先按[接入通用约定](shared-conventions.md)准备 Client，再选择回调类型。标准协议接入见 [OIDC 接入指南](oidc.md)。完整请求、响应 Schema 与错误码见受控非生产环境的 SSO API OpenAPI。

## 选择接入方式

| 回调类型                          | 业务系统负责什么                                                        | IAM 交付什么                              |
| --------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------- |
| [business](#business业务后端兑换) | 后端接收 Code、兑换 Token，并建立与管理本地会话。                       | Token、剩余期限与获准披露的主体信息。     |
| [managed](#managed托管回调)       | 为每个业务 origin 配置 `/sso/callback` 代理，并接入用户信息或网关鉴权。 | 业务域下的局部 Cookie，并跳回原落地地址。 |

本文中的 `UserSession` 指 IAM 根登录，`ClientSession` 指该根登录与单个应用之间的应用会话；业务自建的本地会话由业务自行管理。

## 发现、端点与 Client 配置

`{IAM_ORIGIN}` 为实际访问入口（如 `https://iam.example.com`）。先请求 `GET {IAM_ORIGIN}/sso/.well-known/authentication-configuration` 获取 `authorizationEndpoint`、`logoutEndpoint`、`thirdPartyOAEndpoint`（多入口部署时各入口各自发现）。

| 端点                     | 方法与用途                                          |
| ------------------------ | --------------------------------------------------- |
| `/sso/authorize`         | `GET`，发起授权。                                   |
| `/sso/callback`          | `GET`，IAM 托管回调。                               |
| `/sso/token`             | `POST`，业务后端用 Code 换取协议 Token 与主体信息。 |
| `/api/iam/sso/user-info` | `GET`，按当前 Client 披露配置读取主体。             |
| `/api/iam/sso/authz`     | `GET`，反向代理鉴权与最小用户 Header。              |
| `/sso/logout`            | `GET`，退出 IAM 登录及其关联在线访问。              |

管理员为目标应用配置：不可变 `clientCode`、`ssoSecret`（`business` 兑换用）、`validRedirectUrls`（支持 origin、一级子域 `*` 与末尾 `/*`）、`subjectClaims`（必含 `subjectIdentifier`）、显式 `callbackType`（`managed` 或 `business`），以及 `business` 必填的完整固定 `callbackEndpoint`（`managed` 禁止配置）。目标 Client 须启用、未删除且开启 Custom SSO。

## Client Code 与地址编码

`clientCode` 用于 Basic username、`Client` Header 或局部 Cookie 名时，按 UTF-8 与 RFC 3986 URI component 编码为 `transportClientCode`（字母、数字及 `. _ ~ -` 原样保留，其余字节转 `%HH`）：

| 原值              | `transportClientCode`                           |
| ----------------- | ----------------------------------------------- |
| `legacy:client`   | `legacy%3Aclient`                               |
| `legacy/client`   | `legacy%2Fclient`                               |
| `中文客户端`      | `%E4%B8%AD%E6%96%87%E5%AE%A2%E6%88%B7%E7%AB%AF` |
| `legacy%3Aclient` | `legacy%253Aclient`                             |

64 字符上限按原值 Unicode code point 计数；query 参数直接将原值交给 `URLSearchParams`（避免双重编码）；Cookie 名由 IAM 写入，业务端勿手工拼接。

`redirectUrl` 是登录后最终落地地址，`callbackEndpoint` 是接收 Code 的固定业务回调，二者不可混用。允许列表按协议、host、端口与 path segment 匹配（一级子域 `*` 或末尾 `/*` 允许实际 query）；允许列表含 fragment 时精确匹配，未指定时不限制原 fragment（fragment 内无通配），兑换时须保留完整原 fragment。

## 发起授权

```text
{IAM_ORIGIN}/sso/authorize?client=tender&redirectUrl=https%3A%2F%2Fbiz.example.com%2F&state=opaque-state
```

`client`、`redirectUrl` 必填，`state` 可选。已有有效 `global_session` 时直接授权，否则先经统一登录页认证后继续。若目标应用开启准入策略，不匹配时直接跳往当前入口「无权限访问应用」页（不发 Code），暂态无法判断时返回 `503` 与 `Retry-After`（保留既有会话）。

需要登录时，IAM 将原授权参数保存在服务端，并将浏览器重定向到 `/portal/login?ssoReturn=…`。统一登录页用该句柄检查登录状态，并在认证后访问 `GET /sso/resume?ssoReturn=…`。接入方始终从 `/sso/authorize` 发起授权。

Code 仅消费一次，不重放。`UserSession` 期限固定；Token 响应的 `ttl`（秒）取协议 TTL、`UserSession` 剩余期限与 `ClientSession` 剩余期限最小值，不提供 refresh 或滑动续期。新接入不要在 query 中传递 IAM 登录 Token。

## business：业务后端兑换

IAM 跳转 `callbackEndpoint` 并附带 `code`、`client`、`redirectUrl` 及可选 `state`。业务后端提交：

```http
POST {IAM_ORIGIN}/sso/token
Authorization: Basic {base64(transportClientCode:ssoSecret)}
Content-Type: application/x-www-form-urlencoded

code={urlencoded_code}&redirect_uri={urlencoded_original_redirect_url}
```

仅接受 form body + Basic 认证（拒绝 query、JSON、Bearer client auth、预检及重复/未知参数）。成功响应示例（Wire v5）：

```json
{
  "code": 200,
  "message": "success",
  "data": {
    "sid": "opaque-custom-token",
    "ttl": 300,
    "subject": {
      "version": 5,
      "subjectIdentifier": "00000000-0000-4000-8000-000000001001",
      "profile": { "username": "138550", "name": "张三", "customAttributes": { "office_location": "二楼" } }
    }
  }
}
```

`data.subject` 与应用 UserInfo 的 `data` 结构一致：`subjectClaims` 控制基础资料、任职与角色，`customAttributes` 按稳定编码提供已发布自定义属性（用户属性在 `profile.customAttributes`，获准披露任职的直属组织、岗位与责任目标组织各自在 `customAttributes`；空值与空对象省略）。业务后端自行保存 `sid`、建立本地 HttpOnly Cookie 并跳回 `redirectUrl`。

首次客户端认证失败开启 60 秒固定窗口。相同 Client Code 和来源 IP 在窗口内累计 5 次失败后，后续请求返回 `429`（`SSO.CLIENT_AUTH_RATE_LIMITED`）与 `Retry-After`（剩余等待秒数）。拦截发生在兑换之前，授权码和应用会话仍可用。修正凭据后，等到 `Retry-After` 指定的时间再提交仍有效的 Code。成功兑换会清除该 Client Code 和来源 IP 的失败记录。

其他兑换失败、返回 `500`/`503` 或结果未知时，弃用旧 Code 并重新授权。认证并定位原应用会话后的拒绝（含遇到 Maintenance）会尝试终止原 `ClientSession`（可能使同应用旧 Token 失效）；响应中可选的 `X-IAM-Code-Consumption`、`X-IAM-Client-Session-Revocation`、`X-IAM-Token-Compensation` 诊断头仅供排障，出现 `unknown`/`failed` 时切勿假定撤销已成功。

## managed：托管回调

为每个允许落地 origin 将根路径 `/sso/callback` 代理至 IAM；IAM 从已接受 `redirectUrl` 推导 `origin + "/sso/callback"`（不依赖请求 Host）。托管回调校验并一次消费 Code 后签发 Token，写入业务域 host-only Cookie `local_{transportClientCode}_session`（`HttpOnly`、`SameSite=Lax`、`Path=/`，当前无 `Secure`），再 302 回原落地地址并附带 `token` 与 `state`。失败返回 JSON，须返回业务应用重新授权，切勿刷新带旧 Code 的回调 URL。

## 用户信息与 Gateway 鉴权

```http
GET {IAM_ORIGIN}/api/iam/sso/user-info
Client: {transportClientCode}
Authorization: {sid}
```

`Authorization` 直接传 `sid`（不加 `Bearer` 前缀），服务端优先读取局部 Cookie。`Client: iam` 专用于 IAM 根登录态（须用 `global_session` 或根 Token）。应用 UserInfo 按当前披露配置读取已发布资料（旧有效 Token 同样适用新配置，但资料发布存在异步延迟）。

反向代理鉴权（`Client` 与 `X-Forwarded-Uri` 必填，优先局部 Cookie）：

```http
GET {IAM_ORIGIN}/api/iam/sso/authz
Client: {transportClientCode}
Authorization: {sid}
X-Forwarded-Uri: /business/path
```

成功时在响应 `data` 与 `X-User-Info` Header 中返回相同 Base64 JSON（仅含必有 `subjectIdentifier` 及获准披露的 `username`/`name`，不含数据库 ID、手机号、任职或角色；不做接口级授权）：

```json
{ "version": 1, "subjectIdentifier": "00000000-0000-4000-8000-000000001001", "username": "138550", "name": "张三" }
```

| 状态 / 场景                                                | 接入方处理                                                                       |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `400`：Header/编码非法，或应用未启用 SSO / 协议不匹配      | 修正请求或应用配置，勿当作 Token 过期；不清理 Cookie 或撤销应用会话。            |
| `401`：Token、IAM 登录、应用会话或账号明确失效             | 清理业务本地会话并重新发起授权；来自 Cookie 且明确失效时由 IAM 清理对应 Cookie。 |
| `503`（`AUTH.MAINTENANCE`）及 `Retry-After`：应用维护中    | 在线 UserInfo / `authz` 保留有效 Cookie，稍后重试原请求。                        |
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

当前浏览器已有同用户有效 IAM 登录时 OA 复用原根登录，异用户则先退出旧根再新建；成功后写 `global_session`（`HttpOnly`、`SameSite=Lax`、`Path=/`，当前无 `Secure`）并 302 跳转 `/sso/authorize`（既有跳转仍附带 `token` 查询参数，代理与日志须脱敏）。微信入口 `GET /sso/third-party/wx` 使用微信 `code` 查找已绑定本企业 `wxId` 的 `active` 用户（无 `Formal` 限制），每次均创建新 IAM 登录。

## 退出与接入方责任

浏览器跳转 `/sso/logout?redirectUrl={encoded_after_logout_url}`（优先 `global_session`，兼容 `token` 参数）终止当前 IAM 根登录（无后台退出通知）。省略或留空 `redirectUrl` 时跳转统一登录页。IAM 接受根相对路径和当前入口受管 IAM origin 下的地址。外部地址须匹配已启用且开启 SSO 的应用登记项。Custom SSO 匹配已登记的 `validRedirectUrls`，OIDC 精确匹配 `postLogoutRedirectUris`。提供非空 `client` 时仅核对该应用，省略或留空时核对符合条件的全部应用。目标非法或未登记时，IAM 返回 `400` 并保留当前会话。

`business` 模式应先清本地会话与 Cookie 再跳 IAM 退出，并在服务端妥善保管 `sid`。状态维护与代理核验见[登录与会话运维](../releases/authentication-and-session.md)与[网关管理](../releases/apisix-gateway-release.md)。
