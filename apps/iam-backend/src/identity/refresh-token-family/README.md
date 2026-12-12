# Refresh Token Family

`identity/refresh-token-family` 为在线 Refresh Token 提供协议中性的令牌族状态机、AEAD 宽限响应缓存与共享会话续期不变量，不依赖任何具体协议（OIDC 或 Custom SSO）。

## 模块职责与显式接缝

- **原子令牌族存储（`store.ts`）**：单次 Redis Lua 执行统一时钟判定与状态迁移，覆盖签发（`issueFamily`）、只读检查（`inspect`）、单次消费轮换与宽限命中（`rotateOrClaimGrace`）、重放整族撤销（`revokeOnReplay`）、显式族撤销（`revokeFamily`）与首次签发补偿（`compensateIssuedFamily`）。
- **显式访问令牌键空间接缝**：调用方必须传入自己 `token-state` 持有的 `accessTokenKeyPrefix`（作为独立 `ARGV` 传给 Lua）。模块内部不硬编码或猜测协议访问令牌的键名格式。
- **自密钥 AEAD 宽限层**：宽限密文密钥由 `HKDF-SHA256(oldRefreshToken, familyId, "iam:rt:grace:v1")` 派生，AAD 绑定前缀、客户端、族 ID、旧摘要与调用方指纹。Redis 中不落任何 Refresh Token 或新凭据明文。宽限读取严格遵循排他上界（`now < family.graceUntil`），并在消费旧令牌前校验 `maxGraceExpiresAt > now`。
- **墓碑保留地平线与多代访问凭据索引**：`rfam` 与 `used` 状态 `rt` 记录按单调不缩小的 `replayRetentionExpiresAt`（在线模式锚定至 `UserSession.expiresAt`）保留，确保滑动轮换后早期代际重放仍能定位并撤销当前有效凭据；当前活跃 `rt` 仍按自身 `family.expiresAt` 到期。独立伴随键 `rfam_at:{familyId}` 记录当前及最近 64 个仍有效的历史访问凭据摘要，使 `rfam` 保持纯 v1 结构以支持双向滚动升级，并在整族撤销、重放撤销或新实例再次看到已撤销族时同步清理历史访问凭据（混跑窗口内若仅由旧实例完成撤销，多代历史清理在新实例触达或滚动完成后生效；伴随键损坏时仍撤销当前凭据并返回 `corrupt` 供调用方升级处理）。
- **共享在线刷新不变量（`online-session.ts`）**：集中收口 `matchesRefreshFamilySession`、`renewOnlineRefreshSession`（仅 `active` 展示续期 `ClientSession`，宽限重试不续期）与 `resolveOnlineRefreshLifetimes`（运行时约束有效 Access TTL 不超过有效 Refresh TTL，并与会话上限取小）。

## 消费边界

- Named Interface 为 [index.ts](index.ts)，在 [architecture-guard.ts](../../../../../scripts/architecture-guard.ts) 的 `identity` 组登记。
- 仅由 `sso` 角色下的 [OIDC](../../protocols/oidc/refresh.ts) 与 [Custom SSO](../../protocols/custom-sso/protocol/refresh.ts) 消费；`auth`、`admin`、`integration`、`worker`、`ops` 入口不可达。
- `session-kernel` 不持有指向 `rfam:*`/`rt:*` 的反向指针；根会话或应用会话撤销通过刷新与在线校验时的实例号与 Subject Access 许可检查惰性阻断。
  [令牌族集成测试](../../../test-integration/identity/refresh-token-family/refresh-token-family.integration.test.ts)
