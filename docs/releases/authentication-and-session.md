# 登录与会话

用于更新登录/企微/OIDC 配置、轮换 OIDC 签名密钥、全量清理会话与排查读取缓存异常。日常配置更新保留会话。操作前阅读[运维通用约定](ops-conventions.md)，生产维护从目标版本的 `IAM_BACKEND_IMAGE` 启动 [Ops](deployment.md#一次性-ops-维护环境)。源码执行与环境变量规则见 [Ops README](../../apps/iam-backend/src/surfaces/ops/README.md)。

## 登录响应与授权码升级

两项变更可以独立发布。逐个入口核对版本和回退镜像，记录最后一次旧码签发时间与当时的有效期。

1. **登录响应**。先让所有 Auth API 副本同时返回 `nextStep`、`token` 和 `isMobileSet`。再发布只读取 `nextStep` 的 Portal，更新直连客户端和响应校验器，验证登录响应无需返回根会话凭据。确认已打开或缓存的旧登录页已刷新或退出，且没有调用方依赖旧字段后，再发布只返回 `data.nextStep` 的 Auth API。需要回退旧页面时，先恢复兼容的 Auth API。
2. **授权码**。确认所有 SSO API 入口和回退版本只签发 `ac_` 格式的 Code。以最后一个旧签发实例退出时间作为最后签发时间的上界。等待时间须超过各入口旧实例实际配置的 `IAM_SSO_API_AUTH_CODE_TTL_SECONDS` 和 `IAM_SSO_API_OIDC_AUTHORIZATION_CODE_TTL_SECONDS` 中的最大值，再发布拒绝三段式 Code 的 SSO API。若恢复旧签发实例，须重新计时。

## 登录续接切换

OIDC 和 Custom SSO 只接受带认证状态的版本 2 续接记录。旧 Custom SSO 记录无法确认哪次授权实际完成了认证，旧 OIDC 记录也可能缺少 `id_token_hint` 指定的主体。新版拒绝这些记录，忽略遗留的 `oidc_login_completion` Cookie。已有根会话仍可使用。OA 和微信可信登录的 `resumeHandle` 不受影响。

1. 核对各入口 Auth API 与 SSO API 的 OIDC issuer。暂停创建新的交互授权请求。若要自然排空，从最后一次签发旧句柄起，等待各入口 `IAM_SSO_API_CUSTOM_SSO_CONTINUATION_TTL_SECONDS` 和 `IAM_SSO_API_OIDC_CONTINUATION_TTL_SECONDS` 的最大值。若直接切换，通知仍在登录、补绑或扫码的用户从应用重新发起授权。
2. 排空旧 Auth API 和 SSO API，再一起切换共用数据库的内外网 API 和 Portal 副本。切换期间不要混跑。刷新前端缓存，确认密码和短信登录只提交当前页面的 `oidcReturn` 或 `ssoReturn`。
3. 对每种协议，在同一浏览器打开两个强制登录页。确认每页都要独立认证且只能续接一次，再恢复流量。

本次保留可空的 `protocol_transient_state.completion_digest` 列，旧实例读取 Custom SSO 和退出记录时仍会查询该列。新版不使用列值。过期记录由原清理任务删除。确认所有旧实例已退出、旧句柄均已过期且回退窗口结束后，再单独迁移删除该列。

需要回退时按[完成检查与回退](deployment.md#完成检查与回退)处理。先排空新版实例并等待新版续接过期，核实旧版兼容当前数据和协议状态。不要用备份恢复已撤销的会话。

## SSO 客户端密钥切换

`client_sso_secret_dual_slot` 迁移将现有 SSO Secret 转为 `current` 槽摘要，保留凭据 ID 和更新时间。确认全部写入后才删除旧列。应用和网关继续使用原密钥。Internal API 密钥不受影响。

三个进程使用相同的 pepper 密钥集和当前版本。密钥集为非空 JSON 对象，键为版本号，值为 32 字节随机密钥的 64 位十六进制编码。用 `openssl rand -hex 32` 生成，独立于短信和 OIDC 签名密钥。当前版本默认 `v1`，必须存在于密钥集中。

| 进程      | 密钥集                                         | 当前版本                                             |
| --------- | ---------------------------------------------- | ---------------------------------------------------- |
| Admin API | `IAM_ADMIN_API_CLIENT_SSO_SECRET_PEPPERS_JSON` | `IAM_ADMIN_API_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION` |
| SSO API   | `IAM_SSO_API_CLIENT_SSO_SECRET_PEPPERS_JSON`   | `IAM_SSO_API_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION`   |
| Ops       | `IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON`       | `IAM_OPS_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION`       |

1. 确认管理入口可用并备份数据库。为执行 `ops db migrate` 的容器提供上表的 Ops 配置。若使用 `pnpm --filter @iam/backend db:migrate`，将同一组 Ops 变量注入进程或写入私有的 `apps/iam-backend/env/db/.env`。
2. 停流并排空旧副本后，用新版命令执行迁移。若提供了 pepper，命令会先校验格式和当前版本。存量凭据缺少 pepper 或凭据不完整会使迁移回滚，修正后可重试。空库和已完成双槽迁移的库可省略 pepper。
3. 更新服务，用原密钥逐个验证登录、兑换与刷新后再放流。

后续轮换 pepper 时，先向所有副本分发新版本，再切换当前版本。保留仍有有效密钥引用的旧版本。

以下两类客户端仍需[重新签发密钥](../guides/admin.md#凭据获取与轮换)，并更新对应的应用或网关。

- 已执行旧版双槽迁移，明文已删除且没有摘要的客户端。重跑无法恢复凭据。
- 跨过 `20261207012136_unify_custom_sso_callbacks` 升级时，原先没有密钥的 Custom SSO 客户端。中间迁移生成的密钥会直接转为摘要，调用方无法获取明文。

新建或重建空库时，按[部署步骤](deployment.md)执行 `iam-ops initialize source`，为三个内置应用写入摘要。已初始化的库仅在配置和凭据一致时允许重跑。缺失当前密钥时会报冲突，重跑无法恢复已删除的凭据。

## 密码登录配置

| 位置         | 核对项                                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Auth API     | `IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID` 存在于 `IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON`（缺私钥须启动失败）              |
| SSO 登录页   | 登录和企微扫码绑定使用密码前，按需从同源 `GET /api/iam/auth/login-credential-key` 获取当前公钥，页面内存复用成功结果                 |
| 时间与防重放 | `IAM_AUTH_API_LOGIN_CREDENTIAL_MAX_SKEW_MS`（毫秒）与 `IAM_AUTH_API_LOGIN_CREDENTIAL_NONCE_TTL_SECONDS`（秒）逐副本核对及 Redis 校时 |
| Cap          | SSO 的 `IAM_SSO_WEB_CAP_ENDPOINT`、`SITE_KEY`、`WASM_URL`、`PAKO_URL`                                                                |

> **防重放与升级注意**：时间窗口检查（`abs(now - ts) <= MAX_SKEW_MS`）与 `nonce` 占用在 Redis 端以 `TIME` 为单一权威时钟原子执行，单次写入的 TTL 至少覆盖凭证剩余可接受期（含绑定截止时间）+ 1 秒，且不低于配置的 `NONCE_TTL_SECONDS`。应用默认与开发/生产 Compose 均使用 `300000ms / 660s`；启动校验强制要求 `NONCE_TTL_SECONDS * 1000 > 2 × MAX_SKEW_MS`。升级前核对已有部署覆写值满足该不等式（调大 `MAX_SKEW_MS` 时同步调大 `NONCE_TTL_SECONDS` 并留出安全余量），升级过程保持 `login-credential-nonce:<digest>` 键兼容且禁止清空。

Auth API 启动时从现役 SM2 私钥派生公钥。首次升级先更新全部 Auth API 副本，确认匿名 `GET /auth/login-credential-key` 经各入口可达，再发布 SSO。核对响应头 `Cache-Control: no-store`，以及响应 `data` 中的 `kid`、`alg: "SM2-SM4-CBC"` 和以 `04` 开头的 130 位十六进制 `publicKey`。取钥或校验失败时页面停止提交密码，下次尝试重新取钥。

### SM2 双槽轮换

1. 先让所有 Auth API 副本同时接受旧、新两把私钥。将新私钥加入 `IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON`，保留旧的 `IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID`。使用[文件机密](shrq-ci-and-ops.md#轮换密钥)时，先将新密钥放入备用槽。
2. 确认所有副本均能解密两种凭证后，切换现役 `kid`。使用文件时对调两槽的私钥与标识。逐副本核验接口返回新 `kid`，用已打开的页面和刷新后的页面分别登录。验证错密触发 Cap、无效凭证、过期凭证和重放拒绝。
3. 旧页面会复用旧公钥。待旧页面刷新或退出，再留足凭证有效窗口后移除旧私钥。回退时将旧密钥切回现役，保留新密钥以兼容已打开的页面。轮换无需重建前端或清理 CDN，保留 Redis 防重放键。

## 图片验证码

人机校验策略存放于 PostgreSQL 的 `system_config_section`。默认开启 Cap 和图片验证码。图片验证码仅在 `human_verification.capEnabled` 与 `human_verification.imageCaptchaEnabled` 同时开启时使用。

生产环境始终要求提供 `IAM_AUTH_API_CAP_SECRET`。全部 Auth API 副本共用独立高熵密钥。若部署收紧了 CSP 图片源，须放行验证码区域的 PNG `data:` URL。

限流与时效：取图/换图同操作目标 10 次/分、同 IP 默认 120 次/分，由 `human_verification.imageCaptchaIpRateLimit` 控制。答题同操作目标 1 次/秒、同 IP 180 次/分（IP 取自可信代理配置）；领图票据 5 分钟、答对凭证 1 分钟。验收时在测试浏览器阻断 Cap 核对自动降级、换图失效与 `429 Retry-After`。

## 短信挑战配置

- 在启动 Auth API 前，为所有副本注入相同的 `IAM_AUTH_API_SMS_OTP_PEPPERS_JSON`。该变量是以密钥版本为键的 JSON 对象，值为独立生成的 32 字节随机密钥（64 位十六进制字符，可用 `openssl rand -hex 32` 生成）。生产环境从私有环境注入，避免复用短信签名密钥或 Cap secret。
- `IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION` 默认 `v1`，且必须在密钥映射中存在。轮换时先向全部副本分发新旧两把密钥，再切换发码版本。待最后一个旧版本签发的挑战经过其 TTL 后移除旧密钥。保留原有 Redis 冷却与配额键。
- `sms_challenge` 控制挑战有效期、尝试次数、冷却时间与手机号滚动配额。默认有效期 300 秒，最多尝试 5 次，冷却 60 秒，配额为每小时 5 次、每日 10 次。`IAM_AUTH_API_SMS_OTP_MAX_CONCURRENT_SENDS` 默认 32，按 Auth API 副本限制并发签发。
- 短信发码按来源 IP 限流。`sms_challenge.sendIpRateLimit` 和 `sms_challenge.sendIpWindowMs` 分别控制短信登录和企微首次绑定各自的限流。默认各每分钟最多 10 次。找回密码每分钟最多 20 次。在 Auth API 的 `IAM_AUTH_API_TRUSTED_PROXY_CIDRS` 填入逗号分隔的 APISIX 实际上游连接地址或最小网段，按 Auth API 容器观察到的对端地址填写。可信 APISIX 应覆盖 `X-Real-IP`，并仅从受信任的前置代理解析客户端地址。配置为空、对端不匹配或头部无有效地址时，Auth API 按连接的对端 IP 限流。
- 发布前与短信网关供应商确认四种消息正文（短信登录、找回密码、绑定或更换手机号、企微扫码绑定）的模板白名单和分段。网关签名覆盖完整正文，正文含用途、北京时间截止时刻和保密提醒。
- 协同发布 SSO 表单与 Auth API，并刷新前端缓存。核对 APISIX 路由允许列表覆盖已登录绑手机的发码与提交，以及企微桌面绑定。经正式入口确认匿名绑定发码被拒绝，并核验可信来源配额、`429 Retry-After`、六位码登录和找回密码同页提交后的会话下线结果。
- 网关确认投递后若 Redis 激活回执丢失，用户收到验证码仍可尝试提交。等待返回的冷却时间后再请求发送。公开发码统一报告受理和配置的等待秒数，手机号发送配额在服务端独立执行。未触达网关的短预留最多保留 10 秒，原手机号冷却按配置过期，小时／日配额在调用网关后登记。

## 企业微信扫码登录配置

1. **企微后台与正交能力配置**：在企微自建应用配置公网 HTTPS 可信域名，确认承接手机回调的 Auth API 可出网 HTTPS 访问 `qyapi.weixin.qq.com`。Auth API 将桌面出码与手机回调拆分为两项正交能力按实例启用（SSO API 不再配置企微扫码开关，桌面登录页通过同源 `GET /api/iam/auth/capabilities` 发现能力）：
   - **桌面出码能力**（挂载 `/api/iam/auth/wechat-qr*` 并在 `GET /api/iam/auth/capabilities` 返回 `wechatQrEnabled: true`）：在需要出码的入口 Auth API（纯内网或公网实例均可）配置 `IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN` 为规范的公网 `https:` origin（如 `https://iam.example.com`）。该实例须与同入口 SSO API 保持入口 origin（`IAM_AUTH_API_SSO_ORIGIN` 与 `IAM_SSO_API_SSO_ORIGIN`）和 PostgreSQL 数据库一致。
   - **手机回调能力**（挂载 `/sso/wechat-qr/mobile/*`）：在承接公网 HTTPS 回调的 Auth API 实例配齐 `IAM_AUTH_API_WECHAT_CORP_ID`、`IAM_AUTH_API_WECHAT_CORP_SECRET`、纯数字 `IAM_AUTH_API_WECHAT_QR_AGENT_ID` 与规范的 `https:` 回调地址 `IAM_AUTH_API_WECHAT_QR_CALLBACK_URL`（路径固定为 `/sso/wechat-qr/mobile/callback`，hostname 须与该实例的 `IAM_AUTH_API_SSO_ORIGIN` 一致；后两项须成对配置，仅配一项时启动失败）。手机回调实例须与桌面出码实例共享 Redis DB 和扫码前缀 `IAM_AUTH_API_SESSION_KERNEL_NAMESPACE`。
   - **典型组合**：内外网分入口部署时，内网 Auth API 仅配 `IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN` 指向公网 HTTPS origin，公网 Auth API 配置手机回调（也可同时配桌面出码）；单公网入口时，同一公网 Auth API 同时配置桌面出码（指向自身 `https:` origin）与手机回调。
2. **前置 NGINX 与 APISIX 路由**：前置 NGINX 终止公网 TLS，仅向公网 HTTPS 开放 `/sso/wechat-qr/mobile/*`（公网 HTTP 拒绝转发，禁绕过直连）。APISIX 按 `http_host` 将各入口的 `/api/iam/auth/*`（含 `/api/iam/auth/capabilities` 与 `/api/iam/auth/wechat-qr*`）路由到该入口对应的 Auth API 上游，将公网 HTTPS Host 的 `/sso/wechat-qr/mobile/*` 路由到启用手机回调的 Auth API 上游；SSE 保留流式与 `X-Accel-Buffering: no`（读超时长于心跳）。
3. **日志与追踪脱敏**：若启用 OTel，扫码路由的 sampler 设为 `always_off`。访问与错误日志须省略 query、Cookie、表单与 Referer，防止授权码、state 与续接句柄入日志。
4. **部署与核验**：先应用 NGINX 与网关路由规则，再按常规更新迁移并部署 Auth API、SSO API、Admin API、Admin 与 SSO（须确保处理用户删除的全部 Admin API 副本已同步更新，以同事务释放外部绑定；回退 Auth API 时保留新版 Admin API）。核验各入口 `GET /api/iam/auth/capabilities` 的 `wechatQrEnabled` 符合预期（未启用桌面出码的入口不出码且 `/api/iam/auth/wechat-qr*` 不可用）、手机无 `global_session`、SSE 断连重连可读结果、公网 HTTP 被拦截后放流。关闭某入口桌面出码时清空该实例 `IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN` 并重建；关闭手机回调时同时清空 `IAM_AUTH_API_WECHAT_QR_AGENT_ID` 与 `IAM_AUTH_API_WECHAT_QR_CALLBACK_URL` 并重建；Redis 备份恢复时关闭扫码入口等待在途请求过期后再开放。

## OIDC 入口配置

- **单实例单 origin 配置**：每个 SSO API 实例仅设置单一 `IAM_SSO_API_SSO_ORIGIN`（纯 HTTP(S) origin，规范化拼接 `/oidc` 作为唯一 issuer）与 `IAM_SSO_API_OIDC_CURRENT_JWK_JSON`，同入口 Auth API 的 `IAM_AUTH_API_SSO_ORIGIN` 须与之相同。生产编排 [compose.prod.apps.yaml](../../docker/compose.prod.apps.yaml) 同机内置外网（`auth-api`、`sso-api`，读 `IAM_SSO_ORIGIN`）与内网（`auth-api-internal`、`sso-api-internal`，读 `IAM_INTERNAL_SSO_ORIGIN`）两套独立容器。各容器使用 `IAM_BACKEND_IMAGE`，分别用 `command: ["auth"]` 和 `command: ["sso"]` 启动。两套入口共享 PostgreSQL 与 Redis，SSO API 副本共享签名密钥；若内网入口仅走 HTTP，须显式设置 `IAM_SSO_API_INTERNAL_OIDC_COOKIE_SECURE=false`；仅需单入口时只启动 `auth-api` 与 `sso-api`。`IAM_SSO_API_OIDC_TRUST_PROXY=true` 时取 `X-Forwarded-For` 首项。
- **网关与核验**：APISIX 保留 `/oidc` 路径并按 `http_host` 路由到该入口对应的 SSO API 上游（不注入网络入口头）。公共放流前经受限入口在每个受影响入口完整验证 Discovery、授权、兑换、UserInfo、退出、错误 PKCE/重放/错 issuer/未知 host 拒绝，改 hostname 时用真实浏览器验 Cookie 隔离（`/ready` 不可替代功能验证）。

## 退出通知 Worker

在[生产编排](../../docker/compose.prod.apps.yaml)启动 `worker-oidc-backchannel-logout`。服务使用 `IAM_WORKER_ENABLED_MODULES=oidc-backchannel-logout`，与 SSO API 连接同一 PostgreSQL。Worker 监听 `oidc_bcl_wakeup`，并定期扫描 `oidc_backchannel_logout_delivery` 的到期待投递记录。

| 环境变量                                               | 配置                                                                                                                   |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `IAM_WORKER_OIDC_CURRENT_JWK_JSON`                     | 当前 RS256 私钥，须与所有 SSO API 使用的当前 JWK 和 `kid` 一致。生产编排默认沿用 `IAM_SSO_API_OIDC_CURRENT_JWK_JSON`。 |
| `IAM_WORKER_OIDC_PREVIOUS_JWK_JSON`                    | 可选的上一把私钥，不能与当前 `kid` 重复。仅当前密钥签名。                                                              |
| `IAM_WORKER_BACKCHANNEL_LOGOUT_POLL_INTERVAL_MS`       | 轮询间隔，默认 1000 毫秒。                                                                                             |
| `IAM_WORKER_BACKCHANNEL_LOGOUT_REQUEST_TIMEOUT_MS`     | 单次回调超时，默认 5000 毫秒。                                                                                         |
| `IAM_WORKER_BACKCHANNEL_LOGOUT_ALLOW_PRIVATE_NETWORKS` | 默认 `false`。确需内网回调时，先限制 Worker 的出站访问范围。                                                           |
| `IAM_WORKER_BACKCHANNEL_LOGOUT_ALLOW_LOOPBACK`         | 默认 `false`。生产环境保持关闭。                                                                                       |

使用 PEM 文件时，为 Worker 挂载 `IAM_OIDC_PRIVATE_KEY_FILE` 并设置 `IAM_WORKER_OIDC_CURRENT_KID`。切换签名密钥时一并排空旧 Worker，待各入口 JWKS 发布新公钥后再启动新 Worker。用已登记的 RP 登录并退出，按[接收与校验](../guides/oidc.md#接收与校验)核验通知。排查失败时查看投递记录的 `status`、`attempts`、`last_http_status` 和 `last_error`。

## OIDC 签名密钥轮换

### 签名密钥兼容边界

- 启动时仅加载 `IAM_SSO_API_OIDC_CURRENT_JWK_JSON` 与可选 `PREVIOUS_JWK_JSON` 两个完整 RS256 RSA private JWK 槽（`kid` 唯一非空，仅 current 签名，不支持热更新或 public-only previous）。
- 设 current 为 A、已有 previous 为 P、新 key 为 B：**仅当 P 确认可退役时才可开始轮换**（两槽无法同时容纳 P/A/B）。
- 旧普通 ID Token 至少须接受至「全部旧 signer 排空时刻 + 最长 TTL + RP 时钟宽限」；因 IAM 允许过期 ID Token 作退出 `id_token_hint` 且不限 `exp`，保持既有 hint 兼容须保留对应 key，移除 A 须另走一次停流更新。
- 一旦 B 签发过 Token 或 hint，回退绝不可丢弃 B（无第三个需保留 key 时可切回 A 为 current、B 为 previous）。

### 轮换步骤

1. **停流排空**：备齐新 key B、预期公开 JWK 与回退配置，关闭 OIDC 入口与直连重试，停旧 SSO API signer 并排空，记录最后签名时刻上界。
2. **切换启动**：将 A 移入 `PREVIOUS`、B 设为 `CURRENT`，启动全部入口的所有 SSO API 副本（含扩容模板）。
3. **逐入口与逐副本核验**：在每个 APISIX 入口及每个入口对应的全部 SSO API 副本核对 Discovery 和 JWKS（直连仅在受控管理网进行）。

   将 `IAM_OIDC_CHECK_ORIGIN` 设为本次请求的 origin（经 APISIX 或直连副本管理地址），将 `IAM_OIDC_EXPECTED_ISSUER` 设为该入口实例实际配置的 issuer（`IAM_SSO_API_SSO_ORIGIN` 拼接 `/oidc`）。将 `IAM_OIDC_EXPECTED_JWKS_FILE` 指向预先准备的公开 JWKS JSON，`keys` 包含 A、B 各自的 `kty/kid/alg/use/n/e`。脚本核对 Discovery 的 issuer 和 JWKS URI，以及两个预期公钥的完整字段和值。

   ```bash
   (
     set -euo pipefail
     : "${IAM_OIDC_CHECK_ORIGIN:?请设置 IAM_OIDC_CHECK_ORIGIN}"
     : "${IAM_OIDC_EXPECTED_ISSUER:?请设置 IAM_OIDC_EXPECTED_ISSUER}"
     : "${IAM_OIDC_EXPECTED_JWKS_FILE:?请设置 IAM_OIDC_EXPECTED_JWKS_FILE}"
     oidc_origin=${IAM_OIDC_CHECK_ORIGIN%/}
     curl --disable --fail --silent --show-error --max-time 10 \
       --url "$oidc_origin/oidc/.well-known/openid-configuration" |
       jq -es --arg issuer "$IAM_OIDC_EXPECTED_ISSUER" '
         length == 1 and (.[0] | .issuer == $issuer and .jwks_uri == ($issuer + "/jwks"))
       ' >/dev/null
     curl --disable --fail --silent --show-error --max-time 10 \
       --url "$oidc_origin/oidc/jwks" |
       jq -es --slurpfile expected "$IAM_OIDC_EXPECTED_JWKS_FILE" '
         length == 1 and ($expected | length) == 1 and
         (.[0] | type == "object" and keys == ["keys"] and
           (.keys | type == "array" and length == 2 and
             ([.[].kid] | unique | length) == 2 and
             all(.[]; type == "object" and keys == ["alg", "e", "kid", "kty", "n", "use"]) and
             sort_by(.kid) == ($expected[0].keys | sort_by(.kid))))
       ' >/dev/null
   )
   ```

   在各入口与各副本实测 B 签发，确认 RP 刷新 JWKS 后可验证 B Token 和仍有效的 A Token，并验证须保留的 A 退出 hint。

4. 全部通过后恢复流量。

## 切换到 PostgreSQL 会话存储

[ADR-0066](../adr/0066-store-sessions-tokens-and-login-restrictions-in-postgres.md) 改变了存储和接口。首次升级安排维护窗口。旧会话、令牌、待兑换的授权码、续接请求、登录失败计数和临时限制不迁移。通知用户重新登录。

1. 关闭登录、协议和管理入口，阻断直连重试。排空所有旧版 API 和 Worker。核对目标 PostgreSQL 18.4 实例、备份和旧版 Redis 实际前缀。
2. 应用数据库迁移。核对会话、令牌、授权码、协议临时状态和登录限制表已建立。同步更新四个 API、Worker、Admin 和 SSO 前端，刷新前端缓存。切换期间禁止新旧副本混跑。
3. 在旧 Redis 库中用 `SCAN` 核对下表范围。只对确认归属的旧键分批执行 `UNLINK`，再完整扫描核对残留。保留旧版队列键、读取缓存、扫码、短信、验证码、登录防重放和限流键。切勿清空整库或整个 namespace。
4. 经受控入口确认旧凭据被拒绝。验证新登录、两种协议兑换与刷新、重放拒绝、单会话下线、临时限制解除和对应审计。确认 Worker 正常清理过期行后放流。回退遵循[部署手册](deployment.md#完成检查与回退)。

| 旧状态         | 待核对的键                                                                     |
| -------------- | ------------------------------------------------------------------------------ |
| 会话与索引     | `<旧会话前缀>:unified:v1:*`                                                    |
| Custom SSO     | `<旧会话前缀>:custom-sso:v1:*`                                                 |
| OIDC           | `<旧 OIDC 前缀>:oidc:v1:*`                                                     |
| 账号访问       | `iam:subject-access:v1:*`                                                      |
| 登录失败和限制 | `login-failures:user:*`、`login-blacklist:user:*`、`login-blacklist:idx:users` |

新版 `IAM_AUTH_API_SESSION_KERNEL_NAMESPACE` 用于微信扫码。SSO API 的 `IAM_SSO_API_SESSION_KERNEL_NAMESPACE` 和 `IAM_SSO_API_OIDC_NAMESPACE` 分别用于 Custom SSO 与 OIDC 客户端认证限流。保留这些前缀下仍在使用的键。

## 会话清理

单个用户或会话下线走[管理后台](../guides/admin.md)。以下命令针对 `IAM_OPS_DATABASE_URL` 指向的整个 PostgreSQL 库。执行 `apply` 会清空用户会话、应用会话、令牌、授权码和协议临时状态。登录失败记录和临时限制保留。

1. 停止相关写入，排空 API 和 Worker。在维护环境运行 `inventory`，核对目标库与各表行数。
2. 确认需要全部下线后执行 `apply`，随后运行 `verify`。

   ```bash
   pnpm --filter @iam/backend iam-ops session inventory --writers-stopped --drained
   pnpm --filter @iam/backend iam-ops session apply --writers-stopped --drained
   pnpm --filter @iam/backend iam-ops session verify --writers-stopped --drained
   ```

3. 确认 `verify` 退出码为 0、`status=completed` 且 `tables` 各项为 0 后放流。执行中断或结果未知时，保持停流并重新盘点。第三方本地会话和离线 ID Token 仍由接入方处理。

## 读取缓存异常

Client 配置、通用 Client 查找、Subject Facts 和动态系统配置使用短 TTL 缓存，默认 30 秒。Redis 读取失败或缓存缺失时从 PostgreSQL 加载。提交后失效失败或在途读取回填旧值时，等待缓存到期后经受控入口复核。

- **升级核对**：原通过环境变量覆写的登录锁定、短信挑战/限流、人机校验阈值与开关、全局会话有效期、随机密码长度及供应商注册参数已迁入 `system_config_section`（迁移自动预置默认值，其中 `human_verification.capEnabled` 默认为 `true`）。升级执行数据库迁移后，由完整管理员在 `/iam-admin/system-config` 核对并同步既有生产自定义值。

- **账号访问**。核对 PostgreSQL 的账号状态和访问版本。旧格式或旧版本会话应重新登录。账号状态正常但仍无法交付资料时，按[数据维护](data-maintenance.md)核验已发布 User Document。
- **Client 配置或凭据**。核对已提交配置，再经受限协议或 Internal API 入口验证当前配置与凭据。SSO 密钥在重叠期内仍可使用。到期或撤销后核对旧密钥已失效。
- **Redis 恢复**。核对登录前挑战、限流和队列状态，等待旧缓存到期后经受控入口核验。会话、协议状态和登录限制以 PostgreSQL 为准。

## 恢复边界

- 管理员撤销会话、重置密码和解除限制与审计在同一事务提交。若响应丢失，先用 Request ID 或 Trace ID 核对审计和当前状态。再次按用户下线也会影响新建的会话。
- Worker 记录 `session.expiry.completed` 与 `session.expiry.failed`。持续失败时检查数据库连接、锁等待和过期行积压。过期行留存不延长凭据有效期。
- 恢复 PostgreSQL 备份时，禁止让已撤销的凭据重新生效。无法确认撤销范围时，在停流期间执行[会话清理](#会话清理)。
