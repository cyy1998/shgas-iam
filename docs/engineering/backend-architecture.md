# 后端架构与实现约定

本文维护跨应用的分层装配、事务与写入恢复、认证投影边界及审计日志约定。拓扑与数据权威见[系统架构](system-architecture.md)，共享包与数据库见[共享契约与数据库](contracts-and-database.md)，静态依赖守卫由 `pnpm check:architecture` 机械校验（见[架构守卫](testing.md#架构守卫)）。

## 运行时、分层与装配

`apps/iam-backend/src` 采用模块化单体。五个核心模块各自持有一类业务事实或基础设施。

| 模块        | 职责                                                                 | 允许依赖的核心模块                                |
| ----------- | -------------------------------------------------------------------- | ------------------------------------------------- |
| `directory` | 持有目录源事实及其写入规则，涵盖组织、用户、任职、Client、角色与委托 | `platform`                                        |
| `identity`  | 持有认证与访问状态，执行账号生命周期、Subject Access 和会话管理      | `directory`、`platform`                           |
| `documents` | 从源事实构建、发布和恢复目录文档，对外提供查询与主体 Facts           | `directory`、`identity`、`platform`               |
| `protocols` | 实现 OIDC 与 Custom SSO 各自的协议状态机                             | `directory/domain/client`、`identity`、`platform` |
| `platform`  | 封装 PostgreSQL、Redis、事务、HTTP 和进程资源等基础设施              | 无                                                |

依赖表是核心模块的有向无环图。OIDC 与 Custom SSO 互不依赖，通过目录规则、身份能力和注入的投影依赖完成协议操作。四个业务模块通过框架中性的接口协作，禁止直接依赖 `platform/http`、Hono 和 tRPC。

- `entry/<role>.ts` 只调用同角色的 `surfaces/<role>/bootstrap.ts`。Auth、SSO、Integration、Admin、Worker、Ops 各自构建为 `dist/<role>/index.js`。`scripts/entrypoint-audit.ts` 使用 `bun build --metafile` 检查各入口可达的源码与外部依赖。
- `surfaces/` 是驱动适配器，负责 HTTP、CLI、调度和装配。路由解析参数、取得认证上下文、调用业务操作并映射响应。各角色只依赖核心模块的 Named Interface，角色之间禁止相互导入。业务规则和 SQL 由对应模块持有。
- Named Interface 是供其他模块使用的具体文件，按实际消费者登记在 `scripts/architecture-guard.ts`。同模块可直接引用内部实现，跨模块只能访问已登记文件。保持 `internal/` 私有，使用显式导出。PostgreSQL schema 与现有包兼容出口使用守卫中列出的例外。
- 按业务能力组织垂直切片。命令拥有写入时序、事务和提交后任务，查询拥有读取和投影，纯规则与 PostgreSQL 实现留在切片内部。例如 `directory/organization/admin-commands.ts`、`admin-queries.ts` 和 `internal/postgres.ts`。单实现依赖可从实际 factory 派生类型。独立的 `*.port.ts` 仅用于 Subject Access operation 和 Custom SSO 的多适配器契约。
- 每个角色在 `surfaces/<role>/bootstrap.ts` 装配模块和运行资源。常驻角色通过 `platform/db` 的 `createOwnedDatabase` 管理连接，并用 `verifyDatabaseConnection` 检查就绪。Ops 按命令装配维护连接；Integration API 的用户查询、组织搜索与委托解析使用独立连接池和语句超时，HTTP 超时另行配置。`platform/runtime` 提供 Redis、日志与进程生命周期能力。应用内非生产维护脚本纳入格式与 lint 检查。

### 启动环境变量校验

- IAM 后端 API、Worker 与 Ops 的启动环境变量 schema 复用 `platform/runtime/env-schema` 的校验原语，并通过 `parseEnvSchema` 解析。运行时在自己的 schema 中声明必填条件与跨字段规则。Gateway 的启动校验实现位于应用内部。
- 允许配置 IP 地址、`localhost` 或内网主机名的 HTTP(S) 端点使用 `httpUrlString()` 或 `optionalHttpUrlString()`，禁止直接使用 `z.httpUrl()`。
- 启动校验错误只报告失败的变量名与预先定义的规则说明，可按运行时约定只列变量名。异常、标准错误与日志均禁止回显原始配置值。

## 请求入口与响应

### Route、Middleware 与上下文

- 公共 REST 使用 `*.routes.ts`、`*.handlers.ts`、`*.type.ts`、`*.index.ts`。Admin 只提供管理 tRPC 和 `/ready`。Router 从 `*.adapter.ts` 直接装配至 `surfaces/admin/bootstrap.ts`。Gateway 的薄协议入口位于 `src/http/`。公共会话与 Internal Client HTTP 认证适配位于后端的 `platform/http`。

### 请求、审计与可观测上下文

- Hono Context 留在协议层；actor、审计上下文（`platform/http/audit-request-context`）、`requestId`、`traceId` 显式向下传递，下层不重读请求头。公共 API 通过 `platform/db/audit` 装配审计写入。
- Trace ID 依次取 `traceparent` 的 trace-id、`x-b3-traceid`、`x-trace-id`，缺失时保持缺失不补造。

### HTTP 响应与 OpenAPI

- 成功 JSON 使用 `@iam/contracts-core/http` 的 `c.json(resp.ok(data))`，显式失败使用 `resp.fail(...)`；已有 error middleware 可映射的 domain/API error 直接 throw。OpenAPI route 与非 200 状态码使用 `@iam/contracts-core/http` 数字字面量常量。

## 事务与写入恢复

### Transactions 与 afterCommit

- 同生共死的数据库写入共用一个 `SourceUnitOfWork`。命令将当前 `SourceTx` 传给数据库、审计和文档 Outbox 等参与者，共用 SQL 会话、可观测上下文和 `afterCommit` 注册口。`SourceTx.db` 的类型为 `SqlSession = Omit<DbTransaction, "transaction">`，事务内参与者通过该类型取得 SQL 能力。
- **禁止嵌套 UnitOfWork**。`AsyncLocalStorage` 在数据库事务运行期间标记活动状态，在此期间进入任何 UnitOfWork 都会抛出 `NestedUnitOfWorkError`，避免内层提交后任务提前执行。数据库事务结束时即清除该活动标记，提交后的 `afterCommit` 或异步续接均可正常开启新事务。
- 事务内只做可回滚写入；网络、Redis、会话撤销、通知与缓存失效放在事务外或 `afterCommit`。提交后按注册顺序尝试全部任务：`required` 失败记错并在全部尝试后报错，`bestEffort` 记告警并保留业务成功。
- 事务适配器原样抛回 callback 错误时，UnitOfWork 按错误对象身份记录一次回滚确认，供 Subject Access 决定是否恢复前一屏障；COMMIT 结果未知时交由各 owner 对照持久事实恢复。

### Admin 同对象写入规范

Admin PostgreSQL 写入在同一 UnitOfWork 内完成：锁定 → 重验 → 比较变化 → 写入事实、审计与文档 Outbox（决策见 [ADR-0025](../adr/0025-align-admin-mutation-results-with-committed-facts.md)）。

- **加锁范围与顺序**：
  - 锁定现存目标与完整选中级联集合；只读父对象走普通预检，创建竞争由唯一约束裁决（组织与闭包同事务创建，不锁整棵父树）。
  - **先锁 Employment、后锁 Assignment，各表按 ID 升序**；直接责任命令只锁 Assignment；Set/Clear Primary 与 Transfer 首次取锁前合并全部目标任职，Transfer 随后锁齐选中责任。
  - 账号生命周期先锁 User，再锁精确 transition intent；离职随后锁齐选中 Employment 与 Assignment，重验 HR 资格后原子提交。
- **幂等、变更判定与冲突映射**：
  - 锁后写入零行属不变量失败；同态命令与已结束级联对象保留历史时间。资料编辑仅提交变动字段，同值资料不写审计/Outbox；合法显式状态、安全与授权意图保留 no-op 审计。
  - 基础层统一提取 SQLSTATE 与 constraint（含包装 `cause`），已知唯一冲突按领域映射，未知错误原样上报；事务失败后禁止再查库推断冲突、自动重试或扩大锁范围。
- 父组织暂停/停用前在源事务内预检开放责任，拒绝时业务事实、审计与两类 Outbox 一并回滚。

### Admin 写入结果与失败恢复

Admin mutation 统一返回 `{ changed, result }`，合法无变化返回 `changed: false`。空资料更新返回 400，目标缺失或重复删除通常返回 404，非法转换或唯一冲突返回 409。先校验授权与范围，再处理存在性和冲突信息。重复删除已软删除的 Client 仍记录意图审计，提交后重新尝试终止应用会话，成功完成时返回 `{ changed: false, result: null }`。

| 失败或不确定情况                              | 已知事实                                         | 调用方下一步                                             |
| --------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------- |
| `ADMIN_MUTATION_COMMITTED`                    | 业务已提交，必需的提交后任务或生命周期处理失败   | 重读已提交详情、持续显示修复提示；修复后续作用，禁重放写 |
| COMMIT 结果不确定                             | 无法确认提交或回滚；保留原未知错误               | 读取事实按 owner 恢复，禁推断未生效或自动重试            |
| `ADMIN_LOGIN_STATE_AUDIT_FAILED_AFTER_EFFECT` | Redis 会话或限制作用已发生或可能发生，审计未确认 | 刷新确认当前状态、保留审计修复提示，禁重放操作           |

- **会话管理作用后审计边界**：先写 Redis 再写审计；只要存在至少一项确认变更或 `unknown`，后续审计失败即返回 `ADMIN_LOGIN_STATE_AUDIT_FAILED_AFTER_EFFECT`；**仅当全部目标明确 `failed` 且无确认变更、无 `unknown` 时，才返回普通审计失败**。确认终止数与 `changed` 只计确认结果。
- **SSO Secret 审计先于原文**：专用接口须先确认独立审计提交成功，再交付当前 SSO Secret 原文；审计未确认则拒绝交付并过滤可能含敏感参数的数据库异常。读取响应丢失可直接重读，无需再轮换。
- 即使后续重读成功，只要缓存传播或审计仍未确认，前端须继续保留修复提示。

## 认证、会话与访问控制

- **Client 配置与凭据**：协议与 Admin 按 [Client Snapshot](../../apps/iam-backend/src/identity/client-snapshot/README.md) 的配置读取、凭据接口与提交后失效契约集成。
- **账号访问与会话**：每次独立业务操作只取一次 [Subject Access](../../apps/iam-backend/src/identity/subject-access/README.md) 许可；[Session Kernel](../../apps/iam-backend/src/identity/session-kernel/README.md) 持有协议中性的 `UserSession` / `ClientSession` 与精确撤销。
- **登录限制（`identity/login-restriction`）**：持有失败历史、有效限制与管理索引；`/redis` adapter 持原子转换与服务端时间。解除原子清空限制、历史与索引（无宽限期、不改会话）；索引不决定限制是否有效，用户资料缺失不妨碍查询/解除；Redis 未知报告暂态失败，管理解除先作用再审计。
- **主体投影（`@iam/contracts-core/subject-projection`）**：协议中性的 Catalog、披露裁剪与投影；经注入 port 消费同一份已发布 Facts 并复用本次操作许可（不重读 Client 配置或重认证），仅请求 `subjectIdentifier` 时跳过 Facts。自定义属性按需请求（用户属性独立于 Catalog，组织/岗位属性随披露任职交付）。Facts 缺失或主体错配整份失败；Custom SSO wire 输出前校验主体一致性与 schema，不回退旧格式；组织责任随任职交付，不形成独立授权声明。
- **应用委托（`directory/delegation`）**：API 与 Admin 按认证上下文注入 Client、本人或全局范围。User、Client 与组织删除门禁归各写入口，Internal 写接口返回独立详情或 boolean。写入锁与解析语义见[应用委托](../features/client-delegation.md)。

### Custom SSO、OIDC 与企微扫码续接

- OIDC 与 Custom SSO 各自持有授权、续接、Code、Token 与补偿，单向消费 Kernel、Snapshot、Subject Access 与投影。两个协议模块位于 `src/protocols/`，互不依赖。
- 每个 `sso-api` 与 `auth-api` 实例仅绑定单一配置 origin（`IAM_SSO_API_SSO_ORIGIN`、`IAM_AUTH_API_SSO_ORIGIN`），应用代码不含内外网网络分支；多入口部署运行同镜像独立实例并由 APISIX 按 `http_host` 路由。
- 登录能力发现归 `auth-api` 的 `GET /api/iam/auth/capabilities`（返回 `wechatQrEnabled`），`sso-api` 的 `login-guard` 仅裁决续接。`auth-api` 将桌面出码（`IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN`，挂载 `/api/iam/auth/wechat-qr*`）与手机回调（`IAM_AUTH_API_WECHAT_QR_AGENT_ID` + `IAM_AUTH_API_WECHAT_QR_CALLBACK_URL`，挂载 `/sso/wechat-qr/mobile/*`）拆为两项正交能力按实例启用。
- 同入口的 `auth-api` 与 `sso-api` 共用 Redis DB、Session Kernel namespace、OIDC namespace 与入口 origin；桌面出码实例与独立手机回调实例之间共用 Redis DB 与 Session Kernel namespace。入口路由及绑定契约见[应用接入](../features/application-integration.md#oidccustom-sso-与企微扫码续接)。

### 管理授权

Admin 按请求时数据库事实授权（已获授权请求可在并发撤权后完成）。组织责任区分 full/scoped（混合角色走 full）；HR 在分页前过滤双端并在事务内重验，越界隐藏存在性，日志与阻塞提示不得泄露范围外信息。

## 审计与日志

### 审计安全边界

- 审计仅记业务身份与脱敏变化；密码、哈希、验证码、Secret、Token、Cookie、Authorization、可认证摘要、Redis key、原始 Session Origin、撤销内部会话标识、原始异常与任意上下文一律禁止进入 `details`。
- 运行时审计查询仅按规范 action 精确匹配，不保留旧 action 运行时别名；未知 action 展示回退原文。

### 系统日志

- 使用所属 app 的 Pino logger（data object 在前、message 在后），携带 `event`（稳定小写点分名，不拼动态 ID/URL）、`sourceApp` 与适用的 `requestId`/`traceId`；仅环境校验、进程生命周期、测试、脚本与集中错误处理可用 `console`。
- 禁止记录请求/响应体；输出前脱敏 Authorization、Cookie/Set-Cookie、密码、Token、Secret、私钥、验证码、OIDC code、SM2 私钥、SM4 key material、nonce/credential 原文、Cap token 与 challenge solution；APISIX access log 不含敏感 header 或原始 query。

## 后台处理与恢复

源事务提交后由队列唤醒消费者，发布与恢复以持久版本与处理 token 为准（见 [Documents README](../../apps/iam-backend/src/documents/core/README.md) 与 [Assignment Resolution README](../../apps/iam-backend/src/directory/assignment-resolution/README.md)）。常驻消费与周期 repair 归 [Worker](../../apps/iam-backend/src/surfaces/worker/README.md)，人工维护归 [Ops](../../apps/iam-backend/src/surfaces/ops/README.md)。
