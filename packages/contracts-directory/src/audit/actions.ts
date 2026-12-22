export const auditActionCatalog = [
  { action: "admin.delegation.create", label: "管理员创建应用委托" },
  { action: "admin.delegation.update", label: "管理员更新应用委托" },
  { action: "sso.delegation.create", label: "自助创建应用委托" },
  { action: "sso.delegation.update", label: "自助更新应用委托" },
  { action: "admin.client.admission.save", label: "保存应用准入条件" },
  { action: "admin.client.admission.enabled", label: "开启或关闭应用准入策略" },
  { action: "admin.client.sso_secret_rotate", label: "轮换 SSO Secret" },
  { action: "admin.client.sso_secret_revoke_previous", label: "提前撤销旧 SSO Secret" },
  { action: "admin.client.sso_secret_revoke_all", label: "紧急撤销全部 SSO Secret" },
  { action: "admin.client.sso_secret_read", label: "读取当前 SSO Secret" },
  { action: "admin.custom_attribute_definition.create", label: "创建自定义属性定义" },
  { action: "admin.custom_attribute_definition.update", label: "编辑自定义属性定义" },
  { action: "admin.custom_attribute_definition.enable", label: "启用自定义属性定义" },
  { action: "admin.custom_attribute_definition.disable", label: "停用自定义属性定义" },
  {
    action: "auth.login",
    label: "登录",
  },
  {
    action: "auth.login.password",
    label: "密码登录",
  },
  {
    action: "auth.login.mobile",
    label: "手机登录",
  },
  {
    action: "auth.login.local",
    label: "本地会话登录",
  },
  {
    action: "auth.login.oa",
    label: "OA 登录",
  },
  {
    action: "auth.login.wechat",
    label: "微信登录",
  },
  {
    action: "auth.sms_code.send",
    label: "发送验证码",
  },
  {
    action: "auth.sms_code.verify",
    label: "校验验证码",
  },
  {
    action: "auth.password.reset",
    label: "重置密码",
  },
  { action: "auth.password.reset.revoke_sessions", label: "密码重置后撤销会话" },
  {
    action: "self.password.change",
    label: "自助改密",
  },
  {
    action: "self.mobile.bind",
    label: "绑定手机号",
  },
  {
    action: "self.wecom.bind",
    label: "首次绑定企业微信",
  },
  {
    action: "admin.user.create",
    label: "创建用户",
  },
  {
    action: "admin.user.update",
    label: "更新用户",
  },
  {
    action: "admin.user.status_update",
    label: "更新用户状态",
  },
  {
    action: "admin.user.delete",
    label: "删除用户",
  },
  {
    action: "admin.user.reset_password",
    label: "管理员重置密码",
  },
  {
    action: "admin.user.unlink_wecom",
    label: "解除企业微信绑定",
  },
  {
    action: "admin.session.revoke",
    label: "强制下线单个会话",
  },
  {
    action: "admin.session.revoke_user",
    label: "下线用户全部会话",
  },
  {
    action: "admin.login_restriction.release",
    label: "解除临时登录限制",
  },
  {
    action: "admin.client.create",
    label: "创建应用",
  },
  {
    action: "admin.client.update",
    label: "更新应用",
  },
  {
    action: "admin.client.status_update",
    label: "更新应用状态",
  },
  {
    action: "admin.client.delete",
    label: "删除应用",
  },
  {
    action: "admin.client.sso_select",
    label: "选择 SSO 协议配置",
  },
  {
    action: "admin.client.sso_enabled",
    label: "设置 SSO 启用意图",
  },
  {
    action: "admin.client.rotate_secret",
    label: "轮换应用密钥",
  },
  {
    action: "admin.client.oidc.configure",
    label: "配置 OIDC",
  },
  {
    action: "admin.client.oidc.enable",
    label: "启用 OIDC",
  },
  {
    action: "admin.client.oidc.disable",
    label: "禁用 OIDC",
  },
  {
    action: "admin.client.oidc.remove",
    label: "移除 OIDC",
  },
  {
    action: "admin.client.oidc.rotate_secret",
    label: "轮换 OIDC 密钥",
  },
  {
    action: "admin.client.custom_sso.configure",
    label: "配置 Custom SSO",
  },
  {
    action: "admin.client.custom_sso.enable",
    label: "启用 Custom SSO",
  },
  {
    action: "admin.client.custom_sso.disable",
    label: "禁用 Custom SSO",
  },
  {
    action: "admin.client.custom_sso.remove",
    label: "移除 Custom SSO",
  },
  {
    action: "admin.client.custom_sso.rotate_secret",
    label: "轮换 Custom SSO 密钥",
  },
  {
    action: "admin.role.create",
    label: "创建角色",
  },
  {
    action: "admin.role.update",
    label: "更新角色",
  },
  {
    action: "admin.role.status_update",
    label: "更新角色状态",
  },
  {
    action: "admin.role.delete",
    label: "删除角色",
  },
  {
    action: "admin.role.assignment.create",
    label: "新增角色分配",
  },
  {
    action: "admin.role.assignment.update_scope",
    label: "更新角色分配范围",
  },
  {
    action: "admin.role.assignment.delete",
    label: "删除角色分配",
  },
  {
    action: "admin.organization.create",
    label: "创建组织",
  },
  {
    action: "admin.organization.update",
    label: "更新组织",
  },
  {
    action: "admin.organization.status_update",
    label: "更新组织状态",
  },
  {
    action: "admin.organization.delete",
    label: "删除组织",
  },
  {
    action: "admin.position.create",
    label: "创建职位",
  },
  {
    action: "admin.position.update",
    label: "更新职位",
  },
  {
    action: "admin.position.status_update",
    label: "更新职位状态",
  },
  {
    action: "admin.position.delete",
    label: "删除职位",
  },
  {
    action: "admin.employment.create",
    label: "创建任职",
  },
  {
    action: "admin.employment.update",
    label: "更新任职",
  },
  {
    action: "admin.employment.status_update",
    label: "更新任职状态",
  },
  {
    action: "admin.employment.delete",
    label: "删除任职",
  },
  {
    action: "admin.employment.pause",
    label: "暂停任职",
  },
  {
    action: "admin.employment.resume",
    label: "恢复任职",
  },
  {
    action: "admin.employment.end",
    label: "结束任职",
  },
  {
    action: "admin.employment.transfer",
    label: "转岗",
  },
  {
    action: "admin.employment.set_primary",
    label: "设置主岗",
  },
  {
    action: "admin.employment.clear_primary",
    label: "取消主岗",
  },
  {
    action: "admin.employment.resign_user",
    label: "办理离职",
  },
  {
    action: "worker.employment.enable",
    label: "自动启用任职",
  },
  {
    action: "worker.employment.end",
    label: "自动结束任职",
  },
  {
    action: "admin.organization_responsibility_type.create",
    label: "创建组织责任类型",
  },
  {
    action: "admin.organization_responsibility_type.update",
    label: "编辑组织责任类型",
  },
  {
    action: "admin.organization_responsibility_type.enable",
    label: "启用组织责任类型",
  },
  {
    action: "admin.organization_responsibility_type.disable",
    label: "停用组织责任类型",
  },
  {
    action: "admin.organization_responsibility_assignment.create",
    label: "创建组织责任任命",
  },
  {
    action: "admin.organization_responsibility_assignment.pause",
    label: "暂停组织责任任命",
  },
  {
    action: "admin.organization_responsibility_assignment.resume",
    label: "恢复组织责任任命",
  },
  {
    action: "admin.organization_responsibility_assignment.end",
    label: "结束组织责任任命",
  },
  {
    action: "internal.delegation.create",
    label: "创建应用委托",
  },
  {
    action: "internal.delegation.update",
    label: "更新应用委托",
  },
  {
    action: "internal.purveyor.register",
    label: "注册供应商组织",
  },
  {
    action: "internal.purveyor_contact.register",
    label: "注册供应商联系人",
  },
  {
    action: "system_config.update",
    label: "更新系统配置",
  },
] as const;

type AuditActionCatalogItem = (typeof auditActionCatalog)[number];
export type CanonicalAuditAction = AuditActionCatalogItem["action"];

export const AuditActions = Object.fromEntries(auditActionCatalog.map((item) => [item.action, item.action])) as {
  readonly [Action in CanonicalAuditAction]: Action;
};

export const ORGANIZATION_RESPONSIBILITY_TYPE_AUDIT_ACTIONS = {
  create: AuditActions["admin.organization_responsibility_type.create"],
  update: AuditActions["admin.organization_responsibility_type.update"],
  enable: AuditActions["admin.organization_responsibility_type.enable"],
  disable: AuditActions["admin.organization_responsibility_type.disable"],
} as const;

export const ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS = {
  create: AuditActions["admin.organization_responsibility_assignment.create"],
  pause: AuditActions["admin.organization_responsibility_assignment.pause"],
  resume: AuditActions["admin.organization_responsibility_assignment.resume"],
  end: AuditActions["admin.organization_responsibility_assignment.end"],
} as const;

export interface AuditActionOption {
  label: string;
  value: CanonicalAuditAction;
}

export const auditActionLabels = Object.fromEntries(
  auditActionCatalog.map((item) => [item.action, item.label]),
) as Record<CanonicalAuditAction, string>;

export const auditActionOptions: AuditActionOption[] = auditActionCatalog.map((item) => ({
  label: item.label,
  value: item.action,
}));

export function getAuditActionLabel(action: string): string {
  return Object.hasOwn(auditActionLabels, action) ? auditActionLabels[action as CanonicalAuditAction] : action;
}
