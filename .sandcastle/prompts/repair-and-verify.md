{{PHASE_BOUNDARIES}}

## 集中修复、推前轻量验证与 PR 正文起草

- 按 `AGENTS.md` 路由阅读命中的工程文档、`docs/agents/workflow.md` 与 `GLOSSARY.md`。
- 先核对 `git rev-parse HEAD` 精确等于 `{{CANDIDATE_SHA}}` 且工作树干净；通过 `git log {{BASE_SHA}}..HEAD --oneline` 查阅已集成提交历史。Work Item、全部已集成 tickets（如有）与双轴评审报告已由宿主注入下方。
- 集中处理下方双轴评审报告中的发现，保留全部已集成变更与候选提交历史：所有 Spec 问题与 Standards 硬违例必须修复；对 Standards smell baseline 的 judgement calls 结合代码库规范与改动范围做克制判断，确有收益时做聚焦重构，否则说明取舍理由，并在交接中逐项说明每个 finding 的处置结果。
- 在当前 Integration Branch 以 Conventional Commits 格式的中文提交信息提交聚焦修复并引用相关 issue 编号。
- 在最终干净候选上执行推 PR 前轻量门禁：
  - 运行 `pnpm check`；
  - 对本阶段评审修复涉及的改动，补跑受影响范围的定向 Unit 与定向 Integration（`pnpm test:integration -- --workspace <pkg>` 或 `--file <path>`）；
  - 运行 `git diff --check`。
- 输出 findings 处置摘要、实际命令与结果及未执行项。用 `<pr-title>...</pr-title>` 包裹单行 Conventional Commits 格式的中文 PR 标题（如 `feat(scope): 实现 xxx`），用 `<pr-body>...</pr-body>` 包裹按下方 `pr` 规范与 `GLOSSARY.md` 起草的 PR 正文（关联议题的 `Closes #<number>` 由宿主自动附加并校验，正文内禁止写入超出交付范围的关票指令）。

## PR 正文规范（源自 `pr` skill）

Use this template inside `<pr-body>...</pr-body>`:

```markdown
## Summary

<diagram, diff-sketch, or tree>

## Evidence

- **Before:** <output/failing test run/previous behavior>
  **After:** <passing test run/check output/new behavior>

## Merge Danger

**Door:** <one-way or two-way>

<optional: description>

**Blast Radius:** <one-word or concise description>

<optional: potential ramifications of merge>
```

### Sections

Skip all preambles and keep prose brief. Use the repo's domain language from `GLOSSARY.md` (if it exists).

#### Summary

Pick the smallest view that makes the key point clear:

- Show logic or an algorithm as concise pseudocode.
- Show runtime control flow as a call tree.
- Show UI structure as a component tree, including state and module boundaries that matter.
- Show file responsibility or a broad refactor as a shallow file tree.
- Show component interaction, control flow, or data flow with Mermaid.
- Use `diff` when the point is what changes and the surrounding shape already exists (component change, file-layout change, call-tree/call-stack change, or state/control-flow change).
- Show the whole block when most of it is new, when omitted context would hide ownership or order, or when the reader needs a concrete target shape.

Place each visual next to the short text it supports. Keep only the calls, files, props, states, and boundaries needed. Use one or a few views—don't overwhelm the reader.

#### Evidence

Concrete evidence that the change works. Show a before and after.

- Execution-based evidence is A-tier for non-visual changes: exact commands run, test results, lint/typecheck output, and concise verification details.
- For visual changes where screenshots exist, reference them; otherwise provide concrete execution evidence.

#### Merge Danger

- **Door**: describe whether it's a one-way or two-way door. You can walk back through two-way doors, but not one-way doors. A PR that is cheap to roll back is lower risk; changes involving destructive actions, schema/protocol migrations, or hard-to-reverse decisions are one-way doors.
- **Blast Radius**: the potential impact or scope of the changes introduced by this PR (consider all possibilities: callers, consumers, config/migration compatibility, runtime behavior, etc.).

## Review Baseline & Candidate

- Base SHA: `{{BASE_SHA}}`
- Candidate SHA: `{{CANDIDATE_SHA}}`

## Dual-Axis Review Report

{{REVIEW_REPORT}}

## Work Item

{{SPEC}}

## Integrated Tickets

{{TICKETS}}
