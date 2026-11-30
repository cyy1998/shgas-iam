---
status: accepted
---

# 以固定双 issuer 表达 OIDC 入口信任

OIDC 通过配置显式声明内网与公网 issuer，由可信 Gateway 入口标记选择，绝不从任意请求 `Host` 动态推导。两入口共享 Client、Secret、签名密钥与稳定 Subject Identifier，但不同 issuer 下的 `(iss, sub)` 仍为不同身份；当两项配置相同时自然收敛为单一 issuer。

## 理由与代价

- **确定性归属胜过隐式推导**：网络可达性与协议身份不能依赖未受控请求头推断；接受维护双入口配置、RP 独立接入与双入口验收的成本，换取确定的 issuer、回调与退出归属。共享签名密钥不取消 issuer 校验，可信入口头须由网络隔离与 Gateway 覆盖保证。
- **内核中立与协议绑定**：UserSession / ClientSession 不按 issuer 拆分；协议产物绑定自身 issuer，错入口按协议顺序拒绝（Code 兑换在认证并定位原实例后才发现错 issuer 时，仍承担 [ADR-0035](0035-unify-user-and-client-session-lifecycles.md#一次消费失败撤销与直接-token-定位) 的原实例撤销尝试）。
- **域名 Cookie 隔离**：SSO 内部导航保留相对路径以跟随入口；浏览器 Cookie 按 hostname 隔离（同 host 换端口不构成隔离），不自动同步两域登录与退出状态。配置见[OIDC 双入口配置](../releases/authentication-and-session.md#oidc-双入口配置)。
