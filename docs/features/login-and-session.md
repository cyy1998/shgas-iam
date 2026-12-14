# 登录与会话

## 登录与找回密码

人机校验降级后仍要保证挑战只用于原操作。同一手机号的多个场景共享发送限制，连续切换场景也可能处于冷却期。恢复流程还需要考虑发码后账号或手机号发生变化。见[找回密码测试](../../apps/iam-backend/test-integration/auth/account-recovery)和[登录运维手册](../releases/authentication-and-session.md)。

## 企业微信跨设备扫码登录

手机确认的是本次扫码，桌面浏览器仍需证明自己发起了这次登录。扫码成功和桌面领取成功可能相隔一段时间。排查时要同时核对入口、浏览器绑定和授权续接。见[认证测试](../../apps/iam-backend/test-integration/auth/authentication)。

## 登录与应用会话

用户可能同时持有根会话、多个应用会话及接入方维护的本地会话。终止其中一个应用会话后，仍可能通过根会话再次登录。见[会话与可信观察](../../apps/iam-backend/src/identity/session-kernel/README.md#会话与可信观察)。

## 修改密码与全部下线

验证旧密码后主动改密会保留已有会话。找回密码和管理员重置他人密码会递增账号访问版本，使所有旧会话失效。管理员重置本人密码或下线本人全部会话时，只保留当前管理端根会话。见[账号访问许可](../../apps/iam-backend/src/identity/subject-access/README.md)和[会话管理测试](../../apps/iam-backend/test-integration/admin/session-management)。
