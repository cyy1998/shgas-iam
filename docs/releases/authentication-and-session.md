# 登录与会话

用于更新登录/企微/OIDC 配置、轮换 OIDC 签名密钥、全量清理会话或修复 Client Snapshot。日常配置更新保留会话。操作前阅读[运维通用约定](ops-conventions.md)，生产维护从目标版本的 `IAM_BACKEND_IMAGE` 启动 [Ops](deployment.md#一次性-ops-维护环境)。源码执行与环境变量规则见 [Ops README](../../apps/iam-backend/src/surfaces/ops/README.md)。

## 密码登录配置

| 位置         | 核对项                                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Auth API     | `IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID` 存在于 `IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON`（缺私钥须启动失败）              |
| SSO 构建     | `IAM_SSO_WEB_LOGIN_CREDENTIAL_KID` 与 `IAM_SSO_WEB_LOGIN_CREDENTIAL_PUBLIC_KEY` 与 Auth API 配对                                     |
| 时间与防重放 | `IAM_AUTH_API_LOGIN_CREDENTIAL_MAX_SKEW_MS`（毫秒）与 `IAM_AUTH_API_LOGIN_CREDENTIAL_NONCE_TTL_SECONDS`（秒）逐副本核对及 Redis 校时 |
| Cap          | SSO 的 `IAM_SSO_WEB_CAP_ENDPOINT`、`SITE_KEY`、`WASM_URL`、`PAKO_URL`                                                                |

> **防重放与升级注意**：时间窗口检查（`abs(now - ts) <= MAX_SKEW_MS`）与 `nonce` 占用在 Redis 端以 `TIME` 为单一权威时钟原子执行，单次写入的 TTL 至少覆盖凭证剩余可接受期（含绑定截止时间）+ 1 秒，且不低于配置的 `NONCE_TTL_SECONDS`。应用默认与开发/生产 Compose 均使用 `300000ms / 660s`；启动校验强制要求 `NONCE_TTL_SECONDS * 1000 > 2 × MAX_SKEW_MS`。升级前核对已有部署覆写值满足该不等式（调大 `MAX_SKEW_MS` 时同步调大 `NONCE_TTL_SECONDS` 并留出安全余量），升级过程保持 `login-credential-nonce:<digest>` 键兼容且禁止清空。

更新顺序：停流排空密码登录 → 全量更新 Auth API 副本并核验启动 → 部署匹配公钥构建的 SSO 前端并刷新 CDN → 受控验证有效密码登录、错密+Cap 触发、无效/过期/重放凭证拒绝及时间边界 → 放流。回退须配对恢复 Auth API 与 SSO 前端并清 CDN；严禁批量清空 `login-credential-nonce:<digest>`。

## 图片验证码

启用 `IAM_AUTH_API_CAP_ENABLED` 时图片验证码默认开启。开发和生产应用 Compose（[compose.dev.yaml](../../docker/compose.dev.yaml)、[compose.prod.apps.yaml](../../docker/compose.prod.apps.yaml)）默认均未向容器传入 `IAM_AUTH_API_IMAGE_CAPTCHA_ENABLED`。要单独关闭图片验证码，在 [Compose 覆盖文件](deployment.md#compose-覆盖配置)的 `auth-api.environment` 中加入 `IAM_AUTH_API_IMAGE_CAPTCHA_ENABLED: "false"` 并重建全部 Auth API 副本。

全部 Auth API 副本共用独立高熵 `IAM_AUTH_API_CAP_SECRET`。若部署收紧了 CSP 图片源，须放行验证码区域的 PNG `data:` URL。

限流与时效：取图/换图同操作目标 10 次/分、同 IP 120 次/分；答题同操作目标 1 次/秒、同 IP 180 次/分（IP 取自可信代理配置）；领图票据 5 分钟、答对凭证 1 分钟。验收时在测试浏览器阻断 Cap 核对自动降级、换图失效与 `429 Retry-After`。

## 短信挑战配置

- 在启动 Auth API 前，为所有副本注入相同的 `IAM_AUTH_API_SMS_OTP_PEPPERS_JSON`。该变量是以密钥版本为键的 JSON 对象，值为独立生成的 32 字节随机密钥（64 位十六进制字符，可用 `openssl rand -hex 32` 生成）。生产环境从私有环境注入，避免复用短信签名密钥或 Cap secret。
- `IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION` 默认 `v1`，且必须在密钥映射中存在。轮换时先向全部副本分发新旧两把密钥，再切换发码版本。待最后一个旧版本签发的挑战经过其 TTL 后移除旧密钥。保留原有 Redis 冷却与配额键。
- 短信挑战的 `TTL_SECONDS` 默认 **300 秒**。`MAX_ATTEMPTS` 默认 **5 次**，`COOLDOWN_SECONDS` 默认 **60 秒**，`HOURLY_LIMIT` 和 `DAILY_LIMIT` 默认 **5 次／小时**和 **10 次／天**（按手机号滚动统计）。`MAX_CONCURRENT_SENDS` 默认 **32**，按 Auth API 副本限制并发签发。以上参数均带 `IAM_AUTH_API_SMS_OTP_` 前缀。
- 短信发码按来源 IP 限流。短信登录和企微首次绑定各每分钟最多 10 次，找回密码每分钟最多 20 次。在 Auth API 的 `IAM_AUTH_API_TRUSTED_PROXY_CIDRS` 填入逗号分隔的 APISIX 实际上游连接地址或最小网段，按 Auth API 容器观察到的对端地址填写。可信 APISIX 应覆盖 `X-Real-IP`，并仅从受信任的前置代理解析客户端地址。配置为空、对端不匹配或头部无有效地址时，Auth API 按连接的对端 IP 限流。
- 发布前与短信网关供应商确认四种消息正文（短信登录、找回密码、绑定或更换手机号、企微扫码绑定）的模板白名单和分段。网关签名覆盖完整正文，正文含用途、北京时间截止时刻和保密提醒。
- 协同发布 SSO 表单与 Auth API，并刷新前端缓存。核对 APISIX 路由允许列表覆盖已登录绑手机的发码与提交，以及企微桌面绑定。经正式入口确认匿名绑定发码被拒绝，并核验可信来源配额、`429 Retry-After`、六位码登录和找回密码同页提交后的会话下线结果。
- 网关确认投递后若 Redis 激活回执丢失，用户收到验证码仍可尝试提交。等待返回的冷却时间后再请求发送。公开发码统一报告受理和配置的等待秒数，手机号发送配额在服务端独立执行。未触达网关的短预留最多保留 10 秒，原手机号冷却按配置过期，小时／日配额在调用网关后登记。

## 企业微信扫码登录配置

1. **企微后台与正交能力配置**：在企微自建应用配置公网 HTTPS 可信域名，确认承接手机回调的 Auth API 可出网 HTTPS 访问 `qyapi.weixin.qq.com`。Auth API 将桌面出码与手机回调拆分为两项正交能力按实例启用（SSO API 不再配置企微扫码开关，桌面登录页通过同源 `GET /api/iam/auth/capabilities` 发现能力）：
   - **桌面出码能力**（挂载 `/api/iam/auth/wechat-qr*` 并在 `GET /api/iam/auth/capabilities` 返回 `wechatQrEnabled: true`）：在需要出码的入口 Auth API（纯内网或公网实例均可）配置 `IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN` 为规范的公网 `https:` origin（如 `https://iam.example.com`）。该实例须与同入口 SSO API 保持入口 origin（`IAM_AUTH_API_SSO_ORIGIN` 与 `IAM_SSO_API_SSO_ORIGIN`）、OIDC namespace、Session Kernel namespace 与 Redis DB 一致。
   - **手机回调能力**（挂载 `/sso/wechat-qr/mobile/*`）：在承接公网 HTTPS 回调的 Auth API 实例配齐 `IAM_AUTH_API_WECHAT_CORP_ID`、`IAM_AUTH_API_WECHAT_CORP_SECRET`、纯数字 `IAM_AUTH_API_WECHAT_QR_AGENT_ID` 与规范的 `https:` 回调地址 `IAM_AUTH_API_WECHAT_QR_CALLBACK_URL`（路径固定为 `/sso/wechat-qr/mobile/callback`，hostname 须与该实例的 `IAM_AUTH_API_SSO_ORIGIN` 一致；后两项须成对配置，仅配一项时启动失败）。手机回调实例须与桌面出码实例共享 Redis DB 与 Session Kernel namespace。
   - **典型组合**：内外网分入口部署时，内网 Auth API 仅配 `IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN` 指向公网 HTTPS origin，公网 Auth API 配置手机回调（也可同时配桌面出码）；单公网入口时，同一公网 Auth API 同时配置桌面出码（指向自身 `https:` origin）与手机回调。
2. **前置 NGINX 与 APISIX 路由**：前置 NGINX 终止公网 TLS，仅向公网 HTTPS 开放 `/sso/wechat-qr/mobile/*`（公网 HTTP 拒绝转发，禁绕过直连）。APISIX 按 `http_host` 将各入口的 `/api/iam/auth/*`（含 `/api/iam/auth/capabilities` 与 `/api/iam/auth/wechat-qr*`）路由到该入口对应的 Auth API 上游，将公网 HTTPS Host 的 `/sso/wechat-qr/mobile/*` 路由到启用手机回调的 Auth API 上游；SSE 保留流式与 `X-Accel-Buffering: no`（读超时长于心跳）。
3. **日志与追踪脱敏**：若启用 OTel，扫码路由的 sampler 设为 `always_off`。访问与错误日志须省略 query、Cookie、表单与 Referer，防止授权码、state 与续接句柄入日志。
4. **部署与核验**：先应用 NGINX 与网关路由规则，再按常规更新迁移并部署 Auth API、SSO API、Admin API、Admin 与 SSO（须确保处理用户删除的全部 Admin API 副本已同步更新，以同事务释放外部绑定；回退 Auth API 时保留新版 Admin API）。核验各入口 `GET /api/iam/auth/capabilities` 的 `wechatQrEnabled` 符合预期（未启用桌面出码的入口不出码且 `/api/iam/auth/wechat-qr*` 不可用）、手机无 `global_session`、SSE 断连重连可读结果、公网 HTTP 被拦截后放流。关闭某入口桌面出码时清空该实例 `IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN` 并重建；关闭手机回调时同时清空 `IAM_AUTH_API_WECHAT_QR_AGENT_ID` 与 `IAM_AUTH_API_WECHAT_QR_CALLBACK_URL` 并重建；Redis 备份恢复时关闭扫码入口等待在途请求过期后再开放。

## OIDC 入口配置

- **单实例单 origin 配置**：每个 SSO API 实例仅设置单一 `IAM_SSO_API_SSO_ORIGIN`（纯 HTTP(S) origin，规范化拼接 `/oidc` 作为唯一 issuer）与 `IAM_SSO_API_OIDC_CURRENT_JWK_JSON`，同入口 Auth API 设置相同的 `IAM_AUTH_API_SSO_ORIGIN` 与 `IAM_AUTH_API_OIDC_NAMESPACE`（与 `IAM_SSO_API_OIDC_NAMESPACE` 一致）。生产编排 [compose.prod.apps.yaml](../../docker/compose.prod.apps.yaml) 同机内置外网（`auth-api`、`sso-api`，读 `IAM_SSO_ORIGIN`）与内网（`auth-api-internal`、`sso-api-internal`，读 `IAM_INTERNAL_SSO_ORIGIN`）两套独立容器。各容器使用 `IAM_BACKEND_IMAGE` 并分别启动 `dist/auth/index.js` 或 `dist/sso/index.js`。两套入口共享 PostgreSQL 与 Redis，SSO API 副本共享签名密钥；若内网入口仅走 HTTP，须显式设置 `IAM_SSO_API_INTERNAL_OIDC_COOKIE_SECURE=false`；仅需单入口时只启动 `auth-api` 与 `sso-api`。`IAM_SSO_API_OIDC_TRUST_PROXY=true` 时取 `X-Forwarded-For` 首项。
- **网关与核验**：APISIX 保留 `/oidc` 路径并按 `http_host` 路由到该入口对应的 SSO API 上游（不注入网络入口头）。公共放流前经受限入口在每个受影响入口完整验证 Discovery、授权、兑换、UserInfo、退出、错误 PKCE/重放/错 issuer/未知 host 拒绝，改 hostname 时用真实浏览器验 Cookie 隔离（`/ready` 不可替代功能验证）。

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

## 会话清理

单个用户/会话撤销走[管理后台操作](../guides/admin.md)，本节仅用于清空整个 namespace 下所选 owner 的全部在线状态（不能按 Client 筛选，不解析 value，不影响 nonce/Subject Access/Facts/队列/Snapshot）：

| Owner        | 清理前缀                                                     |
| ------------ | ------------------------------------------------------------ |
| `kernel`     | `<kernel-namespace>:unified:*`（UserSession/ClientSession）  |
| `custom-sso` | `<custom-namespace>:custom-sso:*`（Code/Token/续接）         |
| `oidc`       | `<oidc-namespace>:oidc:*`（Code/Token/续接/退出确认）        |
| `all`        | 上述全部三类 owner（须与各 API 运行时 namespace 逐字节一致） |

1. 关闭受影响登录、在线协议、个人委托、Admin 会话入口与直连重试并排空（Client Maintenance 或等待 TTL 不能替代停流）。
2. 同范围依次执行（单 owner 时三命令统一换目标 owner；`inventory`/`verify` 需 `SCAN`，`apply` 另需 `UNLINK`）：

   ```bash
   pnpm --filter @iam/backend iam-ops session inventory --layout unified --owner all --kernel-namespace '<kernel>' --custom-namespace '<custom>' --oidc-namespace '<oidc>' --writers-stopped --drained
   pnpm --filter @iam/backend iam-ops session apply --layout unified --owner all --kernel-namespace '<kernel>' --custom-namespace '<custom>' --oidc-namespace '<oidc>' --writers-stopped --drained
   pnpm --filter @iam/backend iam-ops session verify --layout unified --owner all --kernel-namespace '<kernel>' --custom-namespace '<custom>' --oidc-namespace '<oidc>' --writers-stopped --drained
   ```

3. `apply` 退出 0 且 `status=completed` 后，`verify` 须完整扫描退出 0 且 `matching=0` 方可放流。失败、超时或中断时（跨 owner 非原子）须重新 `inventory` 核对残留后再清理与 `verify`。IAM 清理不保证第三方本地会话或离线 ID Token 失效。

## Client Snapshot 修复

- **定向修复**（已确认故障仅限单应用协议 Snapshot，可在线执行）：`pnpm --filter @iam/backend iam-ops client-snapshot repair --client-code alpha`，确认退出 0 且 `scope=client-protocol-snapshot` 后经协议入口核验。
- **全量恢复**（通用 Client 缓存失效失败、影响范围未知或 Redis 备份恢复；Internal API Secret 轮换失败时旧 Secret 键无 TTL 须立即关受影响入口）：停用相关认证/协议/集成/管理入口并冻结 Client 写入、排空在途请求后执行：

  ```bash
  pnpm --filter @iam/backend iam-ops client-snapshot repair --all --writers-stopped --drained
  pnpm --filter @iam/backend iam-ops client-snapshot verify --all --writers-stopped --drained
  ```

  确认 `repair` 返回 `scope=all-client-runtime-caches` 且在任何 reader 回源前 `verify` 完整扫描 `matching=0`；随后受限验证当前配置、新旧 Internal Secret 鉴权与 Admin 写后失效，通过再放流。

## 恢复边界

- **Subject Access 屏障**：走[数据维护](data-maintenance.md#subject-access-恢复)，不可靠清会话或手工写 `enabled` 绕过。
- **精确撤销与审计失败**：批量撤销失败仅重试原批次失败/未知项；作用已生效但审计失败时不回滚也不重放，刷新确认状态后补齐审计。
- **Redis 时钟基准**：主从时钟异常须先修时钟与 failover，禁止靠恢复登录态备份补偿。
