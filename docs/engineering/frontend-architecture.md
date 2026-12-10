# 前端架构

本文说明 Admin 与 SSO 的页面、请求、权限与恢复边界。共享类型与浏览器安全限制见[共享契约与数据库](contracts-and-database.md#公开接口与运行环境)，测试编排见[测试与验证](testing.md#收集与编排)。

## 五层模块结构

Admin 与 SSO 都从 `src/main.tsx` 启动。它是 `src/` 根目录唯一的 TypeScript 源文件，可以依赖 `app/`、`constants/` 和 `utils/`。

| 层      | 目录                                                  | 职责                                                                                                           |
| ------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 应用    | `app/`                                                | 路由、外壳、主题、会话和全局反馈。                                                                             |
| 页面    | `pages/`                                              | 装配路由页面。一个目录或一个顶层页面文件划定一个切片，私有组件和 hook 放在切片内的 `components/` 和 `hooks/`。 |
| 特性    | `features/<domain>/`                                  | 承载跨页业务交互。直接放在领域目录下的文件提供聚焦的 Named Interface，私有实现放在 `internal/`。               |
| 共享 UI | `components/`、`hooks/`                               | 放置领域无关的展示组件与通用 React hook。组件与 hook 通过 props 或参数接收业务数据。                           |
| 基础    | `services/`、`lib/`、`utils/`、`constants/`、`types/` | `services/` 提供请求方法与类型，`lib/` 持有客户端实例与 HTTP 封装，其余目录放置辅助函数、常量和类型。          |

### 模块边界

- 页面只能导入同一页面切片内的页面模块。页面和特性可通过公开的应用入口访问会话、权限、主题或反馈。Admin 开放 `app/access.ts`、`app/session.ts`、`app/route-registry.ts` 和 `app/theme.ts`。SSO 开放 `app/feedback.ts` 和 `app/session/sso-context.ts`。
- 跨特性访问或从其他层访问特性时，只能导入特性目录下直接公开的 `.ts` 或 `.tsx` 文件。`features/` 和各特性根目录禁止 `index.ts`、`index.tsx`，公开入口须显式命名导出。
- `components/` 与 `hooks/` 各自可依赖同层及 `utils/`、`constants/`、`types/`。`services/` 可以调用 `lib/`，页面和特性通过 `services/` 使用请求。`services/`、`lib/`、`utils/`、`hooks/`、`constants/` 和 `types/` 禁止依赖 `antd` 与 `@ant-design/*`。`@trpc/*` 导入限于 Admin 的 `services/` 和 `lib/`。前端生产源码须使用显式静态导入或字面量 `import()`，禁止 `import.meta.glob()` 及导入 `src/` 之外的源码。
- 内部依赖图须无环，类型导入也计入。完整依赖矩阵与自动检查见[架构守卫](testing.md#架构守卫)。

### 页面、路由与请求

- Admin 在 `app/route-registry.ts` 定义管理路径与模块 access key。`app/navigation.tsx` 以登记的路径装配懒加载页面、导航菜单及权限过滤。
- Admin 在 `services/` 推断 tRPC 输入输出。SSO 在 `services/` 处理 REST envelope 与认证跳转。SSO 的 `utils/service-error.ts` 定义服务错误，`app/feedback.ts` 将错误转换为界面反馈，`features/human-verification/` 封装人机校验及图片验证码交互。特殊协议 service 可直调 `fetch`。
- `vite.config.ts` 声明子路径、代理与公开构建变量。Admin 使用 `IAM_ADMIN_WEB_*`，SSO 使用 `IAM_SSO_WEB_*`。浏览器代码统一在 `src/constants/config.ts` 读取默认值。Custom SSO 预览与类型消费 `@iam/contracts-core/custom-sso-wire`。

## 浏览器契约

Admin 只依赖 `@iam/contracts-core` 与 `@iam/contracts-directory` 的生产工作区出口。Admin API 生成 `contracts-directory` 的 `./admin-router` 类型契约，前端用它推断 `/api/iam/rpc/*` 的输入与输出。浏览器和前端镜像构建均无需后端工作区。

SSO 只依赖 `@iam/contracts-core` 与 `@iam/contracts-auth` 的生产工作区出口，分别消费协议 wire、HTTP 约定与登录契约。

## 权限与失败恢复

### 管理路由与权限

- 新路由登记到 `app/route-registry.ts`，复用模块 access key 与拒绝路径。模块和集合操作读取服务端 `capability`，资源操作读取 `allowedActions`。角色与组织范围由服务端判定。
- **权限 fail-closed**：权限未加载或加载失败时不开放受保护操作（服务端仍逐请求授权）。
- 按操作结果刷新数据与能力。会话批量撤销区分已终止、失败与未知项，重试范围限于原批次的失败和未知项。响应丢失时先重读状态。账号访问由服务端判断。参见 [Admin 写入结果](backend-architecture.md#admin-写入结果与失败恢复)。

### 会话与配置恢复

- **未完成撤销批次**：仅保存原批次失败或 `unknown` 目标，经用户确认后重试；刷新、切标签或权限变化不得自动提交或清除；未完成期间禁发其他新撤销。响应丢失且无批次记录时重新查询再发起新操作。
- **SSO Secret 展示**。SSO Secret 原文仅存组件内存，刷新或离开页面即清除。

### SSO 登录守卫

- 登录页要求一个 43 字符的续接句柄。Custom SSO 使用 `ssoReturn`，OIDC 使用 `oidcReturn`。缺少句柄、同时传入两种参数或句柄格式错误时，页面拒绝进入登录流程。
- 前端以句柄调用对应的 `/sso/login-guard` 或 `/oidc/login-guard`。服务端先校验目标、续接与浏览器绑定，再探测根会话。页面用响应中的 `clientName` 展示应用名称，名称为空白时用 `clientCode`。
- 守卫允许登录时显示表单。守卫返回 `401` 时保留账号登录，应用名称区域显示「统一身份认证」，企微扫码禁用。暂态故障保留 Cookie，仅在用户手动重试时重新检查。迟到响应不得覆盖重试、目标变化或卸载后的页面。
- 守卫返回 `decision: "login"` 和 `reauth: true` 时，页面用应用名称提示重新验证身份。重认证状态来自守卫响应，普通页面参数无权触发。
- 登录成功或守卫返回 `decision: "continue"` 后，以浏览器地址替换方式访问 `/sso/resume?ssoReturn=…` 或 `/oidc/resume?oidcReturn=…`。Portal 请求遇到普通 `401` 时保留已有的单一续接参数。没有单一续接参数时，经 `/sso/authorize` 使用 Portal 的 Client 和当前页面地址发起授权。找回密码独立于守卫。
- 前端通过同源 `GET /api/iam/auth/capabilities` 查询 `wechatQrEnabled`。守卫确认可登录且入口启用该能力时才显示企微扫码。
