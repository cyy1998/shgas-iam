# 领域文档消费规则（Domain Docs）

本仓库采用单上下文（single-context）领域布局，工程 skills 在探索或设计业务改动时按以下规则消费领域文档：

## 探索前按需阅读

- **业务不变量（首选）**：先读对应主题的[功能与业务规则](../features/README.md)（按主题拆分，避免全量预读）。
- **领域术语**：根级 [`GLOSSARY.md`](../../GLOSSARY.md)——命名存疑或涉及易混概念时查阅。
- **架构决策**：`docs/adr/`（完整清单见[文档索引](../index.md#架构决策)）——需要调整既有约束、边界或确认“为何拒绝方案 B”时阅读相关 ADR。

如目标文档尚未建立，静默继续，不预先空建；待真实术语或决策收敛时再交由 `/domain-modeling` 补齐。

## 术语一致（Use the glossary's vocabulary）

在 issue 标题、Spec、重构方案、假设、类型与测试命名中统一沿用 `GLOSSARY.md` 定义的领域词汇，不漂移到 `_Avoid_` 排除的同义词。遇到未收录概念时先判断属于词汇漂移还是真实领域缺口（后者记录并交 `/domain-modeling`）。

## 显式上报 ADR 冲突（Flag ADR conflicts）

产出若与既有已接受 ADR 冲突，必须显式标出并说明理由，不得静默覆盖：

> _Contradicts ADR-NNNN (`<decision title>`) — but worth reopening because…_
