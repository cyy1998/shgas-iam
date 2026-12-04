# 共享契约与数据库

本文规定共享包选址、浏览器安全边界、DTO 演进与持久化约束。业务机制见[后端架构](backend-architecture.md)。

## 共享代码选址

按实际消费者与运行环境选址；仅因文件名带 DTO 或“未来可能复用”不单设共享包（单 app 专属代码留在 app 内部）：

- **`@iam/contracts-core`** 提供共享枚举、HTTP 响应与状态码、协议 wire schema、主体投影和文档结构。
- **`@iam/contracts-auth`** 提供登录、认证续接与登录凭证契约。**`@iam/contracts-directory`** 提供目录搜索、管理授权、审计与 Admin tRPC 契约。
- **`@iam/domain`** 提供后端复用的纯业务规则、Zod schema 和映射函数。应用负责 OpenAPI 注解，数据库包负责持久化。
- **专用业务能力包**保存跨应用共用的领域能力，入口见[模块实现契约](../index.md#模块实现契约)。隔离场景通过窄子路径解耦，例如 `auth-api` 只消费 `@iam/oidc/wechat-qr`。
- **基础设施包**包括 `db`（schema、relations、迁移、查询与审计持久化）、`api-core`（Hono、OpenAPI 与认证中间件）、`jobs`（BullMQ 与队列接线）、`runtime`（资源生命周期、日志与通用错误）、`unit-of-work`（事务与 `afterCommit`）和 `test-support`（测试夹具）。

## 公开接口与运行环境

- **公开出口**：跨包只消费 `package.json` 声明的导出，禁跨包相对路径或未公开深路径。
- **数据库入口**：`@iam/db` 根入口仅导出 `Database`、`DbTransaction` 和 `DbClient` 类型。生产模块通过公开子路径消费数据库运行时导出，由各应用的 composition 管理连接生命周期。
- **生产依赖**：受保护工作区的 `dependencies` 中，`@iam/*` 依赖须由生产 `src/` 静态 import 或 re-export 使用。仅测试或构建期使用的依赖放入 `devDependencies`，无消费者的依赖直接移除。
- **HTTP 边界**：`@iam/api-core` 通过共享契约识别 Subject Access 错误。`@iam/documents` 提供纯 Zod schema，HTTP 路由所属应用负责 OpenAPI 注解。
- **边缘运行时依赖**：Admin 使用 `contracts-core` 和 `contracts-directory`，SSO 使用 `contracts-core` 和 `contracts-auth`。Gateway 的生产 workspace 依赖只有 `contracts-core`。
- **类型派生**：Admin 从 `@iam/contracts-directory/admin-router` 推断 tRPC 输入与输出。Admin API 生成该契约，并在 typecheck 中检查生成文件和双向类型兼容。有 runtime Zod schema 时用 `z.infer` 派生。

## DTO 字段与兼容演进

- 新增或修改跨边界 DTO 须用显式 `pick` 或 `z.object` 声明白名单字段；请求、普通响应与敏感记录分设，整表 `.omit(...)` 不足以阻止新增数据库列外溢。Schema 须在实际解析/输出边界生效。
- 变更类型、必填/可空或未知字段策略前须检查消费者（strict parser 可能拒绝新增字段）；无法共存时走协调切换，不建通用双版本框架。

## Repository 与数据库

- Repository 经 factory 接收 root 或 transaction `DbClient`，事务由调用方 UnitOfWork 统一拥有；数据库约束守存储完整性，应用 schema 守输入输出。
- 修改 PostgreSQL schema、索引、约束或 Drizzle 派生 schema 前必须阅读 [`db-schema` skill](../../.agents/skills/db-schema/SKILL.md)；涉及 Relations v2 或 RQB v2 时叠加阅读 [`drizzle-v1` skill](../../.agents/skills/drizzle-v1/SKILL.md)。
- 关系定义沿用 `packages/db/src/relations/<domain>/`，同步维护领域与顶层导出。迁移目录以 [Drizzle 配置](../../apps/iam-backend/drizzle.config.ts)为准。
