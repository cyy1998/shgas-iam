# 2026-11 协调升级与一次性清洗笔记（临时）

> **临时文件**：本文件汇总 2026-11 批次的 8 项一次性协调发布步骤与历史审计 action 规范化说明。待全部目标环境完成升级核验后，可直接删除本文件并同步更新 `docs/index.md` 与 `docs/releases/README.md`。

通用部署、完成检查与回退红线见[部署与发布](deployment.md)。

## 切换三个公共后端

1. 按生产模板配置三个镜像和各服务环境变量：迁移 SM2、企微和风控配置到 Auth API，OIDC 签名配置到 SSO API，内部查询与欢迎短信配置到 Integration API。保留现有 PostgreSQL、Redis DB、Session Kernel 与协议 namespace，核对 Auth API 和 SSO API 的内外网 origin 与企微扫码开关。使用当前规范路径构建 Admin 和 SSO 前端（含 `IAM_SSO_WEB_CAP_ENDPOINT=/api/iam/auth/captcha/cap/iam-sso/`）。
2. 新旧版本并行前，冻结 Client 写入（含配置、启停和 Secret 轮换）：关闭 Admin Client 写入入口与直连，暂停相关维护任务，排空在途写入及提交后失效（旧 Admin API 直接删缓存键且旧公共后端回填不检查代际）。切换期间保留公共读取流量，直至切换并排空旧公共后端。
3. 启动三个服务并确认 `/ready`，准备前端制品与环境 manifest。同宿并行运行新旧服务且旧后端占用宿主 `30000` 时，给 `IAM_AUTH_API_PUBLISHED_PORT` 指定空闲端口并保持 Auth API 容器端口 `30000`，按实际网络更新 upstream。切换网关与前端前，将业务网关中直连旧后端（如 `http://api:30000/auth/authz`）的 `forward-auth.uri` 更新为经 APISIX 的规范入口（`/api/iam/sso/authz`、`/api/iam/internal/authz`）或受控直连地址（`sso-api:30002/sso/authz`、`integration-api:30005/internal/authz`）；经 APISIX 的 3 条兼容别名（`/api/iam/public/user-info`、`/api/iam/auth/authz`、`/api/iam/auth/internal-authz`）继续保留，详见[网关管理](apisix-gateway-release.md#iam-路由与代理配置)。
4. 经受控入口验证登录续接、会话鉴权、M2M 鉴权、3 个兼容别名及受影响直连；切换后排空并停止旧公共后端，升级全部 Admin API 副本与维护制品。开放 Client 写入前，在受限入口验证新 Admin API 提交后旧缓存失效且旧 Internal API Secret 被拒。
5. 缓存异常按 [Client Snapshot 修复](authentication-and-session.md#client-snapshot-修复)处理；回退前先冻结并排空 Client 写入，协调恢复 Admin API、公共后端、前端与路由并验证后再解冻。

## 开放应用准入策略

先按常规更新执行正式迁移（为存量应用保留默认关闭策略），再重建 Auth API、SSO API、Admin API、SSO 与 Admin。开放管理端启停前确认内外网全部 SSO API 副本已升级，并在受限入口核对 OIDC 与 Custom SSO 准入结果。回退到不支持准入的版本前先停流需维持准入的应用（旧版会跳过检查）；传播异常按 [Client Snapshot 修复](authentication-and-session.md#client-snapshot-修复)处理。

## 启用手机号和企业微信身份唯一性

准备 PostgreSQL 备份及同一候选的三个公共后端、Admin API、Admin、SSO 与 User Document Worker（迁移会规范化未删除账号的登记值并登记文档更新；停用保留占用，软删除保留原值）：

1. 关闭用户资料写入入口并排空在途请求，停止旧公共后端、Admin API 及相关写库任务。
2. 运行正式 `pnpm --filter @iam/db db:migrate`；若规范化后存在重复值则迁移整体回滚，保持停写查清归属修正后重跑。
3. 启动候选应用与 Worker，发布收敛后经受限入口核对手机号查询、旧企微回调与资料写入，再恢复流量。

## 启用全局角色

按[角色模型决策](../adr/0049-compose-roles-across-clients.md)准备同一候选的 Admin、Admin API、三个公共后端、User Document Worker 及 Ops，先确认数据库备份可恢复：

1. 关闭受影响入口与 User Document 消费，排空在途请求、发布任务与 Ops 操作。
2. 停旧写入/发布进程并执行 `db:migrate`，重建服务并在受限入口核验新版可读既有 User Document、Redis Facts 与有效会话。
3. 确认全部读写/发布进程升级后恢复消费并开放全局角色创建与分配，用验收数据核对跨应用角色发布。一旦写入全局角色，旧版不再兼容，回退须整体恢复匹配旧制品与一致数据。

## 启用组合角色

沿用[启用全局角色](#启用全局角色)流程：开放组合角色创建、分配及包含关系编辑前，确保全部 Admin API、User Document Worker 与 Ops 均为同一支持组合角色的候选，并停用旧版定时/人工构建入口（迁移将存量角色归为基本角色，既有文档可读）。一旦写入组合角色或包含关系，旧版构建会遗漏继承角色，禁止直接回退镜像。

## 启用按日任职有效期

将任职起止字段由时间戳改为可空自然日、加入未启用状态并更新开放任职约束；Admin、Admin API、Integration API、Worker 与 Ops 须在同一停流窗口使用同一候选切换：

1. **备份与停流**：备好匹配的 PG/Redis 备份与新旧制品；关闭 Admin、Internal、对外资料与依赖 Redis Facts 的认证入口，排空写入/发布/重试并停全部旧版进程。
2. **迁移与唯一性核验**：停流下执行 `pnpm --filter @iam/db db:migrate`（旧时间戳按 UTC 读取语义转北京时间自然日，原状态与墓碑保留）。若迁移报逆序记录或重复开放任职，保持停流按样本 ID（或匹配源 schema 的 `iam-ops employment verify`）修正源数据后重跑；迁移后用目标版本运行 `iam-ops employment verify` 确认完整性。
3. **补扫与读模型核验**：受控启动匹配候选的 User Document Worker，等待启动补扫与发布收敛，停流下依次通过 `iam-ops user-document verify-postgres` 与 `verify-redis`（内容差异走[全量重建](data-maintenance.md#document-全量重建)，仅待处理/后处理失败走[日常修复](data-maintenance.md#user-document-日常修复)；Organization Document 无需重建）。
4. **验收与恢复**：受控核对日期保存、任职状态、组织责任与对外传播，清理验收数据并再过两项核验后放流。日期改型提交后旧镜像不再兼容，回退须整体恢复旧制品与一致数据。

## 启用目录自定义属性和 Custom SSO Wire v5

适用于已使用 User/Organization Document schema 1 的环境（保持 schema 1 新增可选属性对象，但旧 reader 严格解析与旧 Worker 无法处理新字段/事件；严格 Custom SSO v4 调用方须同步切 v5）：

1. **停流准备**：备好一致 PG/Redis 备份、同一候选的全部后端/Worker/Ops/前端并协调第三方调用方；关闭目录、属性写与主体交付入口，排空并停旧 Worker/维护任务。
2. **迁移并验存量**：运行 `db:migrate` 并启动匹配服务与 Worker（仍关公共流量与属性写），验证存量文档与 Facts 下的 Internal、OIDC UserInfo 及新版 Custom SSO，随后依次通过 `user-document verify-postgres`、`user-document verify-redis`、`organization-document verify`。
3. **验收属性写入并放流**：确认旧进程均停后经 Admin 写验收属性，核对发布后的 Internal、OIDC 与 Custom SSO，再停用验收定义确认属性省略；排空并重过三项核验后放流。写入属性后旧版不兼容，回退须整体恢复匹配旧制品、调用方与数据。

## 发布 Custom SSO 责任目标的自定义属性

Wire v5 责任目标新增可选 `customAttributes`。启用新版 SSO API 与 User Document Worker 前先更新旧严格 v5 调用方；存量责任目标属性随文档重发生效，升级时按 [Document 全量重建](data-maintenance.md#document-全量重建)回填并核验存量。

## 历史审计 action 规范化

适用于仍含旧审计 action 的环境或旧备份（显式提供 `IAM_OPS_DATABASE_URL`）：

```bash
pnpm --filter @iam/ops iam-ops audit-action inventory
pnpm --filter @iam/ops iam-ops audit-action apply -- --writers-stopped
pnpm --filter @iam/ops iam-ops audit-action verify
```

`apply` 必须先停写并显式传 `--writers-stopped`，仅按确认的固定映射改写 `action`（保留其他字段与身份）；遇旧后缀与 `outcome` 冲突立即中止，不猜测结果。历史详细说明见[文档索引历史快照](../index.md#维护方式)。
