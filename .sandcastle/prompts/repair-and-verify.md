{{PHASE_BOUNDARIES}}

保留 `{{BASE_SHA}}..{{CANDIDATE_SHA}}` 的提交历史。修复验收缺口与硬性问题，逐项说明建议取舍。提交后运行 `pnpm check`、受影响的定向测试与 `git diff --check`，报告结果及未验证项。

用 `<pr-body>...</pr-body>` 包裹 40 行内的中文正文，说明动机、改动、影响与验证。关票引用由宿主追加。

## 评审

{{REVIEW_REPORT}}

## 需求

{{SPEC}}

{{TICKETS}}
