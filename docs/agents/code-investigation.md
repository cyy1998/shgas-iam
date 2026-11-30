# 代码调查与双引擎编排

本页面向 T3 Code 父代理，定义双引擎角色分工、只读调查升级与双轴评审编排。7 个角色契约位于 `.codex/agents/*.toml`（模型与思考档位以 TOML 为准；Sandcastle AFK 直接读取 TOML，Fast Track 轻量直改由父会话单线完成）。

## 双引擎角色与评审编排

| 角色                                                                | 适用场景                                                  | 引擎与模型（TOML 角色以 TOML 为准）                                                        | 调用方式与隔离                                                      |
| ------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| [`code_researcher`](../../.codex/agents/code-researcher.toml)       | 跨文件入口定位、调用链追踪、隔离搜索噪声                  | 同引擎优先：Antigravity 原生 `research`（默认 `inherit`，轻扫可选 `flash`）；Codex 读 TOML | 同引擎原生子代理，`shared`（硬只读沙箱）                            |
| [`deep_researcher`](../../.codex/agents/deep-researcher.toml)       | 事务/并发/幂等/安全边界、证据冲突反证、AFK 难解失败定位   | 默认 Codex 读 TOML（Codex 需异构复核时可选 Antigravity `gemini-4-neon` `xhigh`）           | 跨引擎 `delegate_task(isolation: "shared")`；同引擎原生             |
| `ready-for-agent` 轻量门禁                                          | Spec 与 tickets 交接 AFK 前的四项独立核查                 | **固定** Codex `gpt-6.2-astra`，`reasoningEffort: "xhigh"`                                 | 独立 `delegate_task(role: "review", isolation: "shared")`（只读）   |
| [`standards_reviewer`](../../.codex/agents/standards-reviewer.toml) | 显式 `code-review` 的 Standards 轴（规范 + Fowler smell） | **固定** Codex，读 TOML                                                                    | 与 `spec_reviewer` 并发 `delegate_task(isolation: "shared")`        |
| [`spec_reviewer`](../../.codex/agents/spec-reviewer.toml)           | 显式 `code-review` 的 Spec 轴（需求验收与 scope creep）   | **固定** Codex，读 TOML                                                                    | 与 `standards_reviewer` 并发 `delegate_task(isolation: "shared")`   |
| 浏览器与 UI 视觉验收（按需）                                        | 仅用户明确要求页面检查、交互验证、截图或可视化原型时      | **固定** Antigravity `gemini-4-neon`，`thought_level: "high"`                              | Antigravity 主会话或 `delegate_task`（`preview_*` / `html_render`） |

编排约定：

1. **能力探测**：每条线程首次 `delegate_task` 前先调一次 `orchestrator_capabilities`；目标 provider 或模型不可用时直接上报阻塞，不擅自切换。
2. **稀疏上下文与只读核验**：`delegate_task` 只传稀疏指针（角色 TOML、`AGENTS.md`、issue/spec 编号、固定 base/candidate SHA 与范围）；只读角色须在 `task` 中明确限定只读，返回后由父会话核对 `git status` 干净。
3. **显式双轴评审**：固定候选 SHA 后并发启动两轴 `delegate_task`；每轮复审新建独立 `delegate_task`，findings 由父会话直接修复并验证。
4. **隔离工作树**：父会话脱离主目录用 `t3_worktree_handoff`；用户要求独立 worktree 子任务时先提交父分支基线再调 `delegate_task(isolation: "worktree")`，异步等待通知，停止用 `task_cancel`。

## 调用、升级与外置记忆

- **派发 `code_researcher`**：入口未知、跨 app/package/基础设施追踪调用链、需要带路径和符号的证据，或按独立 subsystem/concern 并行切片时派发。已知单文件、局部小改、常规测试或已覆盖范围由父代理直接处理。
- **升级 `deep_researcher`**：需证明事务/`afterCommit`/原子性、并发/幂等/跨 runtime 一致性、权限绕过或敏感数据流、隐式框架/缓存/队列控制流，或证据与文档冲突需主动反证时升级。一次只启动一个，并传入已有 evidence index 与无需重读的范围，不与 `code_researcher` 重复扫同一区域。
- **边界与外置记忆**：每个调查任务限定单一问题（included/excluded scope 与停止条件），严格只读且禁止递归委派；调查步骤与压缩返回契约以 [`code-researcher.toml`](../../.codex/agents/code-researcher.toml) 与 [`deep-researcher.toml`](../../.codex/agents/deep-researcher.toml) 为准。跨会话恢复时，由父代理将摘要、已排除假设、已覆盖文件与下一步写入 GitHub issue 评论或指定报告路径。
