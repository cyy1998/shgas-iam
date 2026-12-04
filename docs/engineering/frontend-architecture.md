# 前端架构

本文说明 Admin 与 SSO 的页面、请求、权限与恢复边界。共享类型与浏览器安全限制见[共享契约与数据库](contracts-and-database.md#公开接口与运行环境)，测试编排见[测试与验证](testing.md#收集与编排)。

## 页面、路由与请求

- 两个应用均从 `src/main.tsx` 装配 React Router、主题与会话状态；页面私有组件/hook 就近放置，跨页面复用放公共目录。
- `vite.config.ts` 声明子路径、代理与公开构建变量（Admin 为 `IAM_ADMIN_WEB_*`，SSO 为 `IAM_SSO_WEB_*`），浏览器代码统一在 `src/constants/config.ts` 读取默认值；Custom SSO 预览与类型消费 `@iam/contracts-core/custom-sso-wire`。
- **请求分层**：页面只消费 app-local `src/services/` 公开的方法与类型，不直接解析传输协议；Admin 在 service 层推断 tRPC 输入输出，SSO 在 service 层处理 REST envelope 与认证跳转（简单调用直接透传，不建无意义包装层）。`src/lib/` 存放客户端实例与核心运行时设施（如 tRPC client、HTTP 封装），`src/utils/` 存放纯辅助函数与浏览器工具；特殊协议 service 可直调 fetch。

## 浏览器契约

Admin 只依赖 `@iam/contracts-core` 与 `@iam/contracts-directory` 的生产工作区出口。Admin API 生成 `contracts-directory` 的 `./admin-router` 类型契约，前端用它推断 `/api/iam/rpc/*` 的输入与输出。浏览器和前端镜像构建均无需后端工作区。

SSO 只依赖 `@iam/contracts-core` 与 `@iam/contracts-auth` 的生产工作区出口，分别消费协议 wire、HTTP 约定与登录契约。

## 权限与失败恢复

### 管理路由与权限

- 新路由登记到 `admin-route-registry`，复用模块 access key 与拒绝路径。模块/集合操作看服务端 `capability`，资源操作看 `allowedActions`，前端不复制角色或组织范围逻辑。
- **权限 fail-closed**：权限未加载或加载失败时不开放受保护操作（服务端仍逐请求授权）。
- 操作后刷新数据与能力，严格区分已修改、无变化、明确拒绝、暂态故障与结果未知；已提交或作用后失败时重读事实、保留修复提示、禁自动重放（契约见[Admin 写入结果](backend-architecture.md#admin-写入结果与失败恢复)）。会话记录存在不等于账号当前可访问，前端不复制访问屏障判断；阻塞仅展示服务端安全说明。

### 会话与配置恢复

- **未完成撤销批次**：仅保存原批次失败或 `unknown` 目标，经用户确认后重试；刷新、切标签或权限变化不得自动提交或清除；未完成期间禁发其他新撤销。响应丢失且无批次记录时重新查询再发起新操作。
- **Secret 与缓存修复提示**：SSO Secret 原文仅存组件内存，刷新或离开即清除。Client 传播修复提示按 Client 存于 `sessionStorage`，重读详情、后续成功或合法 no-op 均不清除，仅显式修复流程可确认清除。

### SSO 登录守卫

- 登录页要求一个 43 字符的续接句柄。Custom SSO 使用 `ssoReturn`，OIDC 使用 `oidcReturn`。缺少句柄、同时传入两种参数或句柄格式错误时，页面拒绝进入登录流程。
- 前端以句柄调用对应的 `/sso/login-guard` 或 `/oidc/login-guard`。服务端先校验目标、续接与浏览器绑定，再探测根会话。页面用响应中的 `clientName` 展示应用名称，名称为空白时用 `clientCode`。
- 守卫允许登录时显示表单。守卫返回 `401` 时保留账号登录，应用名称区域显示「统一身份认证」，企微扫码禁用。暂态故障保留 Cookie，仅在用户手动重试时重新检查。迟到响应不得覆盖重试、目标变化或卸载后的页面。
- 登录成功或守卫检测到有效根会话后，以浏览器地址替换方式访问 `/sso/resume?ssoReturn=…` 或 `/oidc/resume?oidcReturn=…`。Portal 请求遇到普通 `401` 时保留已有的单一续接参数。没有单一续接参数时，经 `/sso/authorize` 使用 Portal 的 Client 和当前页面地址发起授权。找回密码独立于守卫。
- 前端通过同源 `GET /api/iam/auth/capabilities` 查询 `wechatQrEnabled`。守卫确认可登录且入口启用该能力时才显示企微扫码。
