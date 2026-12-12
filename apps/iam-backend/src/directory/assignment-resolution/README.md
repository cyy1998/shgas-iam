# Assignment Resolution

角色分配决定资格，组织责任描述业务分工。两者都可能随任职失效，责任本身不授予权限。管理端看到的是源分配，协议读取的是已发布事实，二者会短暂不同。

## 任职生命周期

同一变更涉及多个任职和责任时，先按 ID 锁定任职，再按 ID 锁定责任。等待锁期间可能跨过北京时间零点，也可能发生权限变化。最终判断要基于锁内重读。见[生命周期测试](../../../test-integration/directory/assignment-resolution/lifecycle)与[组织责任决策](../../../../../docs/adr/0014-model-organization-responsibility-as-employment-bound-fact.md)。
