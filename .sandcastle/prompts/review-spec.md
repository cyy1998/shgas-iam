{{PHASE_BOUNDARIES}}

## Spec 轴只读审查规范

- 按 `AGENTS.md` 路由阅读命中的工程文档、`docs/agents/workflow.md` 与 `GLOSSARY.md`。
- 你负责双轴评审中的 **Spec** 轴（Standards 轴由独立只读会话并行执行，聚焦“是否忠实实现需求”，不要用代码风格替代需求对账，也不要派生子代理）。
- 先核对 `git rev-parse HEAD` 精确等于 `{{CANDIDATE_SHA}}`，再审阅 `git diff {{BASE_SHA}}...HEAD` 与 `git log {{BASE_SHA}}..HEAD --oneline`。
- Work Item、全部相关 tickets（如有）、人工评论与验收条款已由宿主注入下方上下文。
- 逐条将 Work Item 及 tickets（如有）的验收标准与已确认测试决策追踪到实际代码与测试证据，核查遗漏、部分实现、错误实现、术语偏差与越界改动，不以进程退出码代替验收。
- 以 Markdown 输出结构化 Spec 评审报告，明确列出实际 base/candidate、轴名称、结论，以及每条可执行 gap 对应的需求出处（引用对应 Spec / Ticket 原文行）、文件/位置、证据与后果；若无可执行问题，明确说明本轴未发现问题。

## Spec 评审口径（源自 `code-review` skill）

Report:

- (a) requirements the spec / tickets asked for that are missing or partial;
- (b) behaviour in the diff that wasn't asked for (scope creep);
- (c) requirements that look implemented but where the implementation looks wrong.

Quote the spec or ticket line for each finding. Keep findings concise, concrete, and actionable without omitting real issues.

## Review Scope

- Base SHA: `{{BASE_SHA}}`
- Candidate SHA: `{{CANDIDATE_SHA}}`

## Work Item

{{SPEC}}

## Integrated Tickets

{{TICKETS}}
