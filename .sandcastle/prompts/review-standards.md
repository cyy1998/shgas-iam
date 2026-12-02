{{PHASE_BOUNDARIES}}

## Standards 轴只读审查规范

- 按 `AGENTS.md` 路由阅读命中的工程文档、`docs/agents/workflow.md`、`GLOSSARY.md` 及相关已接受 ADR。
- 你负责双轴评审中的 **Standards** 轴（Spec 轴由独立只读会话并行执行，不要用 Spec 结论掩盖 Standards 问题，也不要派生子代理）。
- 先核对 `git rev-parse HEAD` 精确等于 `{{CANDIDATE_SHA}}`，再审阅 `git diff {{BASE_SHA}}...HEAD` 与 `git log {{BASE_SHA}}..HEAD --oneline`。
- 检查范围覆盖全部仓库工程约定、架构与依赖边界、测试质量原则、Bun 真实 I/O 先 `await` 再同步断言规则以及下方完整 smell baseline；跳过工具已自动检查的格式规则。
- 以 Markdown 输出结构化 Standards 评审报告，明确列出实际 base/candidate、轴名称、结论，以及每条可执行 finding 的文件、位置、规范/smell 类别、硬违例（hard violation）与判断建议（judgement call）区分、后果与证据（引用相关 hunk）；若无可执行问题，明确说明本轴未发现问题。

## Standards 评审口径与 Smell Baseline（源自 `code-review` skill）

Report, per file/hunk where relevant:

- (a) every place the diff violates a documented standard: cite the standard (file + the rule);
- (b) any baseline smell you spot: name it and quote the hunk.

Distinguish **hard violations** from **judgement calls**: documented-standard breaches can be hard, but baseline smells are always judgement calls, and a documented repo standard overrides the baseline. Skip anything tooling already enforces. Keep findings concise, concrete, and actionable without omitting real issues.

On top of whatever the repo documents, the Standards axis always carries the **smell baseline** below: a fixed set of Fowler code smells (_Refactoring_, ch.3) that applies even when a repo documents nothing. Two rules bind it:

- **The repo overrides.** A documented repo standard always wins; where it endorses something the baseline would flag, suppress the smell.
- **Always a judgement call.** Each smell is a labelled heuristic ("possible Feature Envy"), never a hard violation. Like any standard here, skip anything tooling already enforces.

Each smell reads _what it is_ → _how to fix_; match it against the diff:

- **Mysterious Name**: a function, variable, or type whose name doesn't reveal what it does or holds. → rename it; if no honest name comes, the design's murky.
- **Duplicated Code**: the same logic shape appears in more than one hunk or file in the change. → extract the shared shape, call it from both.
- **Feature Envy**: a method that reaches into another object's data more than its own. → move the method onto the data it envies.
- **Data Clumps**: the same few fields or params keep travelling together (a type wanting to be born). → bundle them into one type, pass that.
- **Primitive Obsession**: a primitive or string standing in for a domain concept that deserves its own type. → give the concept its own small type.
- **Repeated Switches**: the same `switch`/`if`-cascade on the same type recurs across the change. → replace with polymorphism, or one map both sites share.
- **Shotgun Surgery**: one logical change forces scattered edits across many files in the diff. → gather what changes together into one module.
- **Divergent Change**: one file or module is edited for several unrelated reasons. → split so each module changes for one reason.
- **Speculative Generality**: abstraction, parameters, or hooks added for needs the spec doesn't have. → delete it; inline back until a real need shows.
- **Message Chains**: long `a.b().c().d()` navigation the caller shouldn't depend on. → hide the walk behind one method on the first object.
- **Middle Man**: a class or function that mostly just delegates onward. → cut it, call the real target direct.
- **Refused Bequest**: a subclass or implementer that ignores or overrides most of what it inherits. → drop the inheritance, use composition.

## Review Scope

- Base SHA: `{{BASE_SHA}}`
- Candidate SHA: `{{CANDIDATE_SHA}}`

## Work Item

{{SPEC}}

## Integrated Tickets

{{TICKETS}}
