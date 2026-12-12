{{PHASE_BOUNDARIES}}

## 集中修复、推前轻量验证与 PR 正文起草

- 按 `AGENTS.md` 路由阅读命中的工程文档与 `GLOSSARY.md`。
- 先核对 `git rev-parse HEAD` 精确等于 `{{CANDIDATE_SHA}}` 且工作树干净；通过 `git log {{BASE_SHA}}..HEAD --oneline` 查阅已集成提交历史。Work Item、全部已集成 tickets（如有）与双轴评审报告已由宿主注入下方。
- 集中处理下方双轴评审报告中的发现，保留全部已集成变更与候选提交历史：所有 Spec 问题与 Standards 硬违例必须修复；对 Standards smell baseline 的 judgement calls 结合代码库规范与改动范围做克制判断，确有收益时做聚焦重构，否则说明取舍理由，并在交接中逐项说明每个 finding 的处置结果。
- 在当前 Integration Branch 以 Conventional Commits 格式的中文提交信息提交聚焦修复并引用相关 issue 编号。
- 在最终干净候选上执行推 PR 前轻量门禁：
  - 运行 `pnpm check`；
  - 对本阶段评审修复涉及的改动，补跑受影响范围的定向 Unit 与定向 Integration（`pnpm test:integration -- --workspace <pkg>` 或 `--file <path>`）；
  - 运行 `git diff --check`。
- 输出 findings 处置摘要、实际命令与结果及未执行项。用 `<pr-title>...</pr-title>` 包裹单行 Conventional Commits 格式的中文 PR 标题（如 `feat(scope): 实现 xxx`），用 `<pr-body>...</pr-body>` 包裹按下方 PR 正文规范与 `GLOSSARY.md` 起草的 PR 正文（关联议题的 `Closes #<number>` 由宿主自动附加并校验，正文内禁止写入超出交付范围的关票指令）。

## PR 正文规范（对齐 `t3-pstack`）

在 `<pr-body>...</pr-body>` 内输出 40 行以内的中文正文（代码标识符、命令、路径、API 名称与 `GLOSSARY.md` 术语保留原文），跳过寒暄与背景铺垫，按以下固定顺序使用二级标题并省略空节：

```markdown
## Why

## What changed

## Scope

## Tradeoffs

## Blast Radius

## Verification
```

### 各节编写规则

- `## Why`：首句直接说明交付目标与动机，不复述完整任务背景。
- `## What changed`：聚焦实质行为与边界变化，写出真实符号、路径或状态流；仅在有助于理解时附最小结构视图。
- `## Scope`：说明包含与明确排除的改动范围；边界已清晰且无额外排除项时省略。
- `## Tradeoffs`：仅记录审阅者会追问的被否决方案与取舍理由；无此类取舍时省略。
- `## Blast Radius`：说明受影响的调用方、协议或迁移兼容性、运行时行为及回滚成本（可逆或单向变更）。
- `## Verification`：逐条列出实际执行的命令、结果与未执行项（例如无特权沙箱跳过 `pnpm test:e2e`，由远端 `ci-gate` 覆盖）；不粘贴原始长日志。

## Review Baseline & Candidate

- Base SHA: `{{BASE_SHA}}`
- Candidate SHA: `{{CANDIDATE_SHA}}`

## Dual-Axis Review Report

{{REVIEW_REPORT}}

## Work Item

{{SPEC}}

## Integrated Tickets

{{TICKETS}}
