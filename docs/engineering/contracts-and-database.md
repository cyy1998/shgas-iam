# 共享契约与数据库

工作区依赖按消费者和运行环境划分。后端领域逻辑、仓储与协议适配留在 `apps/iam-backend`。业务机制见[后端架构](backend-architecture.md)。

## 共享代码选址

| 浏览器契约包               | 职责                                                       |
| -------------------------- | ---------------------------------------------------------- |
| `@iam/contracts-core`      | 公共枚举、HTTP 响应与状态码、协议 wire、主体投影、文档结构 |
| `@iam/contracts-auth`      | 登录、认证续接与登录凭证                                   |
| `@iam/contracts-directory` | 目录、管理授权、审计与生成的 Admin tRPC 契约               |

三个契约包均可由浏览器直接消费。纯后端规则归所属领域模块。HTTP adapter 负责 OpenAPI 注解，`platform/db` 负责持久化。跨角色共用实现见[模块实现契约](../index.md#模块实现契约)。

## 公开接口与运行环境

- 跨包只消费 `package.json` 声明的出口。包内有实际消费者的 DTO 留在原模块。
- 生产工作区的 `@iam/*` 依赖须由生产 `src/` 静态导入或重新导出。仅测试或构建期使用的依赖放入 `devDependencies`。
- Admin 使用 core 和 directory，SSO 使用 core 和 auth，Gateway 的生产工作区依赖只有 core。
- Admin 从 `@iam/contracts-directory/admin-router` 推断 tRPC 输入与输出。使用 `pnpm --filter @iam/backend contract:generate` 重生成 `./admin-router` 契约，后端 typecheck 校验生成文件和双向类型兼容。有运行时 Zod schema 时用 `z.infer` 派生类型。

## DTO 字段与兼容演进

- 用显式 `pick` 或 `z.object` 声明跨边界 DTO 的白名单。分别定义请求、普通响应与敏感记录，在实际解析或输出时应用 schema。
- 变更类型、必填性、可空性或未知字段策略前检查消费者。无法兼容时协调切换。

## Repository 与数据库

- 后端 schema、关系、迁移和审计持久化位于 `apps/iam-backend/src/platform/db`。关系定义位于 `relations/<domain>/`，修改后同步领域与顶层导出。
- 各角色的 composition 管理 DB 连接。Repository factory 接收根连接或事务的 `DbClient`，事务由调用方的 UnitOfWork 管理。用户、组织、岗位与任职共用 `directory/repositories` 中的仓储能力。
- 修改 PostgreSQL schema、索引、约束或 Drizzle 派生 schema 前阅读 [db-schema skill](../../.agents/skills/db-schema/SKILL.md)。涉及 Relations v2 或 RQB v2 时同时阅读 [drizzle-v1 skill](../../.agents/skills/drizzle-v1/SKILL.md)。
- 从仓库根目录运行 `pnpm --filter @iam/backend db:check`、`pnpm --filter @iam/backend db:generate` 或 `pnpm --filter @iam/backend db:migrate`。迁移目录与连接配置以 [Drizzle 配置](../../apps/iam-backend/drizzle.config.ts) 为准。
