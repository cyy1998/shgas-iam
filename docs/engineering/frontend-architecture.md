# 前端架构

本文说明 Admin 与 SSO 的页面、请求、权限与恢复边界。共享类型与浏览器安全限制见[共享契约与数据库](contracts-and-database.md#公开接口与运行环境)，测试编排见[测试与验证](testing.md#收集与编排)。

## 页面、路由与请求

- 两个应用均从 `src/main.tsx` 装配 React Router、主题与会话状态；页面私有组件/hook 就近放置，跨页面复用放公共目录。
- `vite.config.ts` 声明子路径、代理与公开构建变量（Admin 为 `IAM_ADMIN_WEB_*`，SSO 为 `IAM_SSO_WEB_*`），浏览器代码统一在 `src/constants/config.ts` 读取默认值；Custom SSO 预览与类型消费 `/wire` 浏览器出口。
- **请求分层**：页面只消费 app-local `src/services/` 公开的方法与类型，不直接解析传输协议；Admin 在 service 层推断 tRPC 输入输出，SSO 在 service 层处理 REST envelope 与认证跳转（简单调用直接透传，不建无意义包装层）。`src/lib/` 存放客户端实例与核心运行时设施（如 tRPC client、HTTP 封装），`src/utils/` 存放纯辅助函数与浏览器工具；特殊协议 service 可直调 fetch。

## 权限与失败恢复

### 管理路由与权限

- 新路由登记到 `admin-route-registry`，复用模块 access key 与拒绝路径。模块/集合操作看服务端 `capability`，资源操作看 `allowedActions`，前端不复制角色或组织范围逻辑。
- **权限 fail-closed**：权限未加载或加载失败时不开放受保护操作（服务端仍逐请求授权）。
- 操作后刷新数据与能力，严格区分已修改、无变化、明确拒绝、暂态故障与结果未知；已提交或作用后失败时重读事实、保留修复提示、禁自动重放（契约见[Admin 写入结果](backend-architecture.md#admin-写入结果与失败恢复)）。会话记录存在不等于账号当前可访问，前端不复制访问屏障判断；阻塞仅展示服务端安全说明。

### 会话与配置恢复

- **未完成撤销批次**：仅保存原批次失败或 `unknown` 目标，经用户确认后重试；刷新、切标签或权限变化不得自动提交或清除；未完成期间禁发其他新撤销。响应丢失且无批次记录时重新查询再发起新操作。
- **Secret 与缓存修复提示**：SSO Secret 原文仅存组件内存，刷新或离开即清除。Client 传播修复提示按 Client 存于 `sessionStorage`，重读详情、后续成功或合法 no-op 均不清除，仅显式修复流程可确认清除。

### SSO 登录守卫

- Service 解析协议结果，hook 管理超时、取消与过期响应，页面呈现互斥状态（检查中 / 续接中 / 无效请求 / 暂态故障 / 登录表单）。
- 先校验目标、续接与浏览器绑定，再探测根会话，**guard 明确允许后才显示表单**；检查失败视为暂态故障（保留 Cookie，仅手动重试），不得降级为无会话。
- 迟到响应不得覆盖重试、目标变化或卸载后页面；有效根续接采用 history replacement 防止后退重入；找回密码不经过此守卫。
- 登录能力发现独立于 `login-guard`：SSO 前端通过同源 `GET /api/iam/auth/capabilities` 查询 `wechatQrEnabled`，失败时 fail-closed 视为禁用，不在前端代码内区分内外网入口。
