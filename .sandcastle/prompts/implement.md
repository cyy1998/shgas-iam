{{PHASE_BOUNDARIES}}

## 任务与仓库规范

- 按 `AGENTS.md` 路由阅读命中的工程文档，并核对 `docs/agents/workflow.md` 与 `GLOSSARY.md`。
- 父 Spec、当前 ticket、阻塞关系与人工评论已由宿主注入下方上下文。
- 开始修改前核对当前分支、工作树与已有恢复提交，保留有效的既有进度，只修改本票授权范围。
- 遵循下方 TDD 与深模块设计规范实施（AFK 无人值守模式覆盖：不要停下来向用户提问确认 seams，也不要调用 `Skill` 工具；直接依据父 Spec、当前 ticket 验收条件、ADR 与现有公开接口确定测试 seams 并推进实现）。
- 遵循 `docs/agents/workflow.md#验证节奏`：票级实施阶段只运行受影响范围的**聚焦测试**（相关 workspace 的 Unit、typecheck、适用文档检查、受影响包的定向 Integration `pnpm test:integration -- --workspace <pkg>` / `--file <path>` 与 `git diff --check`）；**禁止**在本阶段运行全仓 `pnpm verify` 或全量 Integration。
- 在当前工作分支（Integration Branch）以 Conventional Commits 格式的中文提交信息创建聚焦提交并引用本票编号，保持工作树干净。
- 完成标记由宿主写入，禁止手工写入 `Sandcastle-Ticket:` trailer。
- 在最终输出中给出交接摘要（实际命令、结果、未验证项与干净候选 SHA）。

## 测试驱动开发规范（源自 `tdd` skill）

TDD is the red → green loop. This reference makes that loop produce tests worth keeping: what a good test is, where tests go, the anti-patterns, and the rules of the loop. Every section applies on every cycle: consult them before and during the loop, not after.

When exploring the codebase, read `GLOSSARY.md` (if it exists) so test names and interface vocabulary match the project's domain language, and respect ADRs in the area you're touching.

### What a good test is

Tests verify behavior through public interfaces, not implementation details. Code can change entirely; tests shouldn't. A good test reads like a specification: "user can checkout with valid cart" tells you exactly what capability exists, and it survives refactors because it doesn't care about internal structure.

Good test characteristics:

- Integration-style: test through real interfaces, not mocks of internal parts.
- Tests behavior users/callers care about; uses public API only; survives internal refactors.
- Describes WHAT, not HOW; one logical assertion per test.

Bad test red flags:

- Mocking internal collaborators or testing private methods.
- Asserting on call counts/order.
- Test breaks when refactoring without behavior change.
- Test name describes HOW not WHAT.
- Verifying through external means instead of the interface.

### Seams: where tests go

A **seam** is the public boundary you test at: the interface where you observe behavior without reaching inside. Tests live at seams, never against internals.

Before writing tests in AFK mode, identify the public interfaces and seams dictated by the Spec, Ticket acceptance criteria, and existing modules so testing effort lands on the critical paths and complex logic instead of every trivial edge case. Do not pause to ask the user for seam confirmation.

### When to Mock

Mock at **system boundaries** only:

- External APIs (payment, email, external HTTP services, etc.)
- Databases (sometimes — prefer test DB)
- Time/randomness
- File system (sometimes)

Don't mock:

- Your own classes/modules
- Internal collaborators
- Anything you control

At system boundaries, design interfaces that are easy to mock:

1. **Use dependency injection**: pass external dependencies in rather than creating them internally.
2. **Prefer SDK-style interfaces over generic fetchers**: create specific functions for each external operation instead of one generic function with conditional logic.

### Anti-patterns

- **Implementation-coupled**: mocks internal collaborators, tests private methods, or verifies through a side channel (querying the database instead of using the interface). The tell: the test breaks when you refactor but behavior hasn't changed.
- **Tautological**: the assertion recomputes the expected value the way the code does (`expect(add(a, b)).toBe(a + b)`, a snapshot derived by hand the same way, a constant asserted equal to itself), so it passes by construction and can never disagree with the code. Expected values must come from an independent source of truth: a known-good literal, a worked example, the spec.
- **Horizontal slicing**: writing all tests first, then all implementation. Bulk tests verify _imagined_ behavior: you test the _shape_ of things rather than user-facing behavior, the tests go insensitive to real changes, and you commit to test structure before understanding the implementation. Work in **vertical slices** instead: one test → one implementation → repeat, each test a **tracer bullet** that responds to what the last cycle taught you.

### Rules of the loop

- **Red before green.** Write the failing test first, then only enough code to pass it. Don't anticipate future tests or add speculative features.
- **One slice at a time.** One seam, one test, one minimal implementation per cycle.
- **Refactoring is not part of the loop.** Keep implementation slices minimal and focused; larger cleanup belongs to the review/repair stage, not the red → green implementation cycle.

## 模块与接口设计规范（源自 `codebase-design` skill）

Design **deep modules**: a lot of behaviour behind a small interface, placed at a clean seam, testable through that interface. The aim is leverage for callers, locality for maintainers, and testability for everyone.

- **Depth is a property of the interface, not the implementation.** A deep module can be internally composed of small, mockable, swappable parts; they just aren't part of the interface.
- **The deletion test.** Imagine deleting the module. If complexity vanishes, it was a pass-through. If complexity reappears across N callers, it was earning its keep.
- **The interface is the test surface.** Callers and tests cross the same seam. If you want to test _past_ the interface, the module is probably the wrong shape.
- **One adapter means a hypothetical seam. Two adapters means a real one.** Don't introduce a seam unless something actually varies across it.
- **Designing for testability**: (1) Accept dependencies, don't create them; (2) Return results, don't produce side effects where practical; (3) Keep a small surface area (fewer methods, fewer params).

## Dispatch Baseline

- Baseline SHA: `{{BASE_SHA}}`

## Parent Spec

{{SPEC}}

## Ticket

{{TICKET}}
