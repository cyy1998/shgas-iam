# 应用委托

委托只回答谁能代办。受托人使用自己的身份，接入应用仍须判断本次业务的办理资格。组织树调整可能改变既有委托的覆盖范围。自然到期的委托仍可延期，清理关联对象时要区分到期和手动结束。

解析异常时，把整批失败当作没有委托会错误地改变经办人。调用方处理见 [Internal API](../guides/internal-api.md#应用委托m2m)，取舍见 [ADR-0020](../adr/0020-provide-fail-closed-privilege-delegation-resolution.md)。[管理端测试](../../apps/iam-backend/test-integration/admin/delegation)和[解析测试](../../apps/iam-backend/test-integration/integration/delegation/client-delegation.integration.test.ts)分别覆盖写入冲突与读取行为。
