---
status: accepted
---

# 签发应用登录授权前检查应用准入

OIDC 与 Custom SSO 在签发新应用登录授权前（含已有 `UserSession` 直接授权与首次登录续接）统一按目标应用的准入策略校验用户资格；IAM 管理后台继续沿用自身管理授权。业务规则见[应用准入](../features/application-integration.md#应用准入)。

## 策略配置与事实时效

- **仅拦截新授权**：准入在创建/续期 `ClientSession` 与签发 Code 前执行，不撤销已签发的 Code、Token 或既有会话。这允许管理员平滑调整准入而不踢掉在线用户，代价是收紧策略后既有有效会话仍可用至原期限或显式撤销。
- **复用快照与已发布文档**：准入策略纳入 [Client Runtime Snapshot](0021-bind-protocol-runtime-cache-consistency-to-snapshot-acquisition.md)，判定复用已发布 User Document（目标应用的有效 Client Role + Global Role，独立于披露配置）与 Filter DSL 语义（空值原子比较为假、外层 `not` 可为真）。选择复用已发布文档以保持与目录查询语义一致，代价是源资料或角色变更后存在无上限异步传播延迟；文档不可得时返回暂态可重试错误，账号可访问性仍由 [Subject Access](0029-check-subject-access-once-per-business-operation.md) 独立把关。
- **保存值精确匹配编码**：组织/岗位/角色条件按保存时的编码字符串精确比较，改编码后不自动重写历史条件；若原编码被其他对象复用也会命中，由编辑器标出缺失编码并由管理员显式修订。

## 拒绝表现与隐私边界

- Custom SSO 明确不匹配直接跳转 IAM 无权限页；交互式 OIDC 返回 `access_denied` + `error_uri`，`prompt=none` 省略 `error_uri`。无权限页、管理审计与运行日志均省略具体规则条件与用户属性，防止向未授权用户泄露筛选逻辑。
