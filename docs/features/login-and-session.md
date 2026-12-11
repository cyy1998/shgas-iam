# 登录与会话

决策见 [ADR-0013](../adr/0013-guard-login-page-reentry-with-authentication-continuation.md)、[ADR-0029](../adr/0029-check-subject-access-once-per-business-operation.md)、[ADR-0035](../adr/0035-unify-user-and-client-session-lifecycles.md) 与 [ADR-0052](../adr/0052-complete-wecom-qr-login-at-the-originating-browser.md)。

## 登录与找回密码

- **登录守卫**。统一登录页只承接有效 Authentication Continuation。已有根会话满足协议要求时直接续接原应用。协议要求重认证时，守卫返回 `reauth: true`，页面提示重新验证身份并显示登录方式。检查暂态失败时提示重试并保留 Cookie。找回密码独立可用，账号不存在或未绑手机时统一拒绝并停止发码（展示脱敏手机号存在轻微枚举暴露）。
- **人机校验（Cap → 图片验证码降级）**：优先使用 Cap；Cap 无法启动、求解失败或等待超 **10 秒**时，原表单自动降级为同源图片验证码（有效期 **2 分钟**，换图作废旧图，答对仅自动重试原操作一次，取消保留表单）。覆盖密码登录、短信登录、发短信、找回密码查脱敏号、找回密码提交及企微首次绑定验密/短信；证明绑定原操作、目标及短信用途且一次消费。
- **统一短信挑战**：短信登录、找回密码、绑定或更换手机号、企微首次绑定均使用固定 **6 位数字字符串**，保留前导零。挑战绑定用途、用户和手机号，网关确认发送后生效。短信标明用途、实际截止时间和保密提醒。首次验码成功即消费，超过有效期或达到单码错误次数上限时挑战失效。重发替换旧挑战，并保留累计登录或恢复失败记录。验码随业务提交执行。
- **验证码存储**：Redis 保存 HMAC-SHA256 摘要与密钥版本，使用独立的服务端 pepper。日志与审计排除验证码、pepper 和可验证摘要。
- **跨场景发送限额**：同一手机号在四个场景共享冷却、滚动小时和滚动日发送限额。网关拒绝或超时的发送尝试仍计入配额并保留冷却。公开接口的来源限流以及绑定接口的冷却与配额限流使用 `429 Retry-After`。具体策略配置见[短信挑战配置](../releases/authentication-and-session.md#短信挑战配置)。
- **公开短信发码**：公开 `POST /api/iam/auth/sms/send` 仅接受 `login` 和 `password_reset`。发码先做人机校验和来源 IP 限流，仅向启用账号的已绑定手机号投递。通过前置检查后统一返回受理结果及配置的重试等待秒数，账号绑定、单号限流和投递结果均不影响公开响应。登录提交时，手机号未登记、账号停用、临时登录限制或验证码校验失败均返回同一登录错误。
- **两步找回密码**：先确认账号与脱敏手机，再在同页发码并向 `POST /api/iam/auth/recovery/password-reset` 提交六位验证码及新密码。发码按可信来源 IP 限流，手机号以账号当前绑定为准。提交先做人机校验与恢复预算检查，再校验验证码格式和密码强度，通过后才消费验证码。恢复失败按用户名累计，15 分钟内最多 10 次，独立于 Temporary Login Restriction。
- **密码重置事务**：消费验证码后计算密码哈希。事务内锁定用户行，复核账号启用、未删除且手机号一致，同事务更新密码、递增访问版本并记录成功审计。码已消耗而写库失败时须重新取码，结果未知时先核对密码是否生效。
- **绑定与更换手机号**：未绑手机引导和个人设置仅允许有效 IAM 根 `UserSession` 发码与提交（`POST /api/iam/auth/account/mobile/send-code` 与 `POST /api/iam/auth/account/mobile`）。发码按用户每 10 分钟限 10 次，并预检号码占用。提交成功验码后写库，不同账号并发绑定同一号码由数据库唯一索引裁决。
- **密码凭证防重放**：加密凭证的时间窗口配置注意事项见[密码登录配置](../releases/authentication-and-session.md#密码登录配置)。

## 企业微信跨设备扫码登录

- **跨设备扫码流程**：登录页通过同源 `GET /api/iam/auth/capabilities` 发现企微扫码能力（请求失败时 fail-closed 隐藏入口）。启用桌面出码的入口（无论是纯内网入口还是公网入口）在有效 Authentication Continuation 下出码；二维码指向配置的公网 HTTPS 手机回调 origin，手机经该入口完成企业微信网页授权并在看到目标应用与电脑粗粒度设备提示后确认或取消，最终由发起扫码的原桌面浏览器一次性领取结果并建立 `UserSession` 续接原授权。扫码请求最长 **5 分钟**且受原续接期限约束；换码作废旧请求，切登录方式保留原请求；多台手机扫同一码时首次有效确认/取消胜出。
- 企微首次绑定发码先按可信来源 IP 限流。短信挑战额外绑定扫码请求，其有效期取短信策略、扫码请求与 Authentication Continuation 三者中最早的截止时间。
- **多身份绑定与兼容**：通过 `(CorpID, idType, idValue)` 识别本企业 `userid` 与外部 `openid`。一个 IAM 用户可绑 **1 个** `userid` 和 **多个** `openid`，每个企微身份同时仅归 1 个未删除账号（停用保留占用，软删除释放）。未绑定身份在原电脑凭密码或已登记手机短信验证并绑定（遵守冷却、人机校验与登录限制）；即使后续准入被拒、扫码超时或浏览器未收到结果，已保存绑定仍保留。完整管理员可逐条解绑（不中断手机已确认且仍有效的扫码请求）；旧 `/sso/third-party/wx` 沿用本企业 `userid` 绑定。

## 登录与应用会话

- `UserSession` 到期时间固定。`ClientSession` 可跨协议复用，在授权和在线 Refresh Token 刷新时单调延长，上限为所属 `UserSession.expiresAt`。
- OIDC 和 Custom SSO 的 `prompt=login` 或不满足的 `max_age` 可触发重认证，OIDC 也会在 `id_token_hint` 的主体与当前主体不一致时要求登录。同用户且访问上下文相同时，重新认证会原地刷新 `authTime` 和 `amr`，保留 `global_session`、到期时间及其他应用会话。换号会新建根会话、替换 Cookie，并尽力撤销旧根会话。见 [ADR-0013](../adr/0013-guard-login-page-reentry-with-authentication-continuation.md)。
- 退出单个应用会话不影响根或其他应用；终止 `UserSession` 立即阻断所有关联应用的后续在线访问。
- 账号暂停、停用或删除后，新操作按账号状态与访问版本拒绝访问。账号事实缓存默认 15 秒，提交后尽力失效。已获许可的在途操作可完成，重新启用账号时旧版本会话仍失效。参见 [Subject Access](../../apps/iam-backend/src/identity/subject-access/README.md)。

## 查看和终止会话

- 管理操作保护当前登录；批量撤销先固定开始时选定的目标实例，不自动覆盖新建会话；有界列表不完整，不能当作实时在线人数。
- 部分失败或结果未知（`unknown`）不回滚已确认终止项，也不自动重试；仅在用户确认后针对原批次失败/未知项重试，响应丢失且无批次记录时先重查再发起新操作。

## 修改密码与全部下线

- **改密不撤会话**：`POST /api/iam/auth/account/password` 在同一事务保存新密码与审计，**不撤销**既有 `UserSession` 或 `ClientSession`。
- **找回密码后尽力撤会话**：密码重置提交后先尽力使账号访问缓存失效，再按 Subject Identifier 捕获并尝试撤销全部活跃 `UserSession` 及其关联 `ClientSession`，包含提交请求携带的根会话。响应分别报告密码已重置、会话撤销是否完成及撤销审计状态。撤销存在未完成或未知项时，用户应重新登录后核对活跃会话或联系管理员。目标捕获失败时报告撤销未完成。撤销审计写入失败且撤销已生效或结果未知时，记录 `auth.password_reset.revocation_audit_failed_after_effect`。其他撤销审计写入失败记录 `auth.password_reset.revocation_audit_failed`。
- **全部下线保根撤应用**：本人全部下线**保留当前 `UserSession`**，终止其关联的全部 `ClientSession` 及本次选中的其他根会话。
- 账号暂停、停用、删除或离职后，服务端在提交后尽力撤销会话。后续访问在读取到新版本时拒绝旧会话，即使 Redis 中仍有会话记录。

## 临时登录限制与异常处理

- 失败过多触发临时限制仅阻止新认证，不影响已有会话与账号状态；提前解除原子清除失败历史且无宽限期。
- 管理员撤销会话或解除登录限制时，Redis 先执行操作。后续审计写入失败会记录 `admin.login_state.audit_fallback`，接口仍返回操作结果。IAM 退出与第三方本地会话、离线 ID Token 的边界见[退出责任](application-integration.md#退出责任)。
