# 共享契约与数据库

本文规定共享包选址、浏览器安全边界、DTO 演进与持久化约束。业务机制见[后端架构](backend-architecture.md)。

## 共享代码选址

按实际消费者与运行环境选址；仅因文件名带 DTO 或“未来可能复用”不单设共享包（单 app 专属代码留在 app 内部）：

- **`@iam/contracts`**：跨端或跨应用稳定枚举、schema、类型与紧贴契约的 helper（`@iam/contracts/http` 导出数字字面量 HTTP 状态码）。
- **`@iam/domain`**：同时包含纯业务规则（不依赖 DB/OpenAPI/网络/runtime，亦不反向依赖 DTO）与后端复用的 DB 派生 DTO/mapper/audit helper，**不能把整个包视为浏览器安全或纯模块**。
- **专用业务能力包**：`client-snapshot`、`login-credential`、`login-restriction`、`subject-access`、`session-kernel`、`custom-sso`、`oidc`、`client-subject-projection`、`delegation`、`assignment-resolution`、`documents`、`filter-engine`、`sms`；有浏览器消费者时仅通过显式 `/wire` 子路径暴露（如 `@iam/custom-sso/wire`、`@iam/delegation/wire`）或独立薄包（如 `@iam/login-credential`），隔离场景通过窄子路径解耦（如 `auth-api` 仅消费 `@iam/oidc/wechat-qr`）。
- **基础设施包**：`db`（schema/relations/migrations/query helpers）、`api-core`（Hono/OpenAPI/tRPC 装配与认证中间件）、`jobs`（BullMQ 资源与队列接线）、`runtime`（日志/观测/Redis/进程/维护/通用错误）、`unit-of-work`（事务与 `afterCommit`）、`test-support`（仅开发与测试依赖）。

## 公开接口与运行环境

- **公开出口**：跨包只消费 `package.json` 声明的导出，禁跨包相对路径或未公开深路径。
- **数据库入口**：`@iam/db` 根入口仅导出 `Database`、`DbTransaction` 和 `DbClient` 类型。生产模块通过公开子路径消费数据库运行时导出，由各应用的 composition 管理连接生命周期。
- **生产依赖**：受保护工作区的 `dependencies` 中，`@iam/*` 依赖须由生产 `src/` 静态 import 或 re-export 使用。仅测试或构建期使用的依赖放入 `devDependencies`，无消费者的依赖直接移除。
- **HTTP 边界**：`@iam/api-core` 通过共享契约识别 Subject Access 错误。`@iam/documents` 提供纯 Zod schema，HTTP 路由所属应用负责 OpenAPI 注解。
- **浏览器安全陷阱**：浏览器代码仅 value-import `contracts`、`login-credential` 或显式浏览器子路径，禁 value-import `domain`、`db` 或服务端基础设施。**注意 `@iam/login-credential` 依赖密码库、时间、随机数与 Web API——公开导出与 type-only 兼容均不证明浏览器可加载，修改或跨环境使用前须核对实际执行分支。**
- **类型派生**：Admin tRPC 类型通过后端公开出口 type-only 推断，不复制 DTO；有 runtime Zod schema 时用 `z.infer` 派生。

## DTO 字段与兼容演进

- 新增或修改跨边界 DTO 须用显式 `pick` 或 `z.object` 声明白名单字段；请求、普通响应与敏感记录分设，整表 `.omit(...)` 不足以阻止新增数据库列外溢。Schema 须在实际解析/输出边界生效。
- 变更类型、必填/可空或未知字段策略前须检查消费者（strict parser 可能拒绝新增字段）；无法共存时走协调切换，不建通用双版本框架。
- 既有 `packages/domain` 中仍存在直接从 `select*Schema` 整表或 `.omit(...)` 派生的 DTO（如 `OrganizationSchema`、`EmploymentSchema`、`DbUserSchema`、`DbClientSchema` 等）；修改其形状或来源字段时改为显式白名单，无关改动不触发批量迁移。

## Repository 与数据库

- Repository 经 factory 接收 root 或 transaction `DbClient`，事务由调用方 UnitOfWork 统一拥有；数据库约束守存储完整性，应用 schema 守输入输出。
- 修改 PostgreSQL schema、索引、约束或 Drizzle 派生 schema 前必须阅读 [`db-schema` skill](../../.agents/skills/db-schema/SKILL.md)；涉及 Relations v2 或 RQB v2 时叠加阅读 [`drizzle-v1` skill](../../.agents/skills/drizzle-v1/SKILL.md)。
- **文件约定**：表定义放 `packages/db/src/schema/<domain>/`（列 helper 在 `schema/_shared/`），关系放 `relations/<domain>/`，迁移放 `src/migrations/`，同步维护领域与顶层导出；使用 `snakeCase.table`/`schema`、TS camelCase、DB snake_case；表派生 Zod 用 `drizzle-orm/zod`，关联表显式声明主键、索引与唯一约束。
