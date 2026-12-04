import {
  ClientSsoCallbackType,
  ClientSsoProtocol,
  ClientStatus,
  EmploymentStatus,
  OrganizationLevel,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationResponsibilityTypeCode,
  OrganizationStatus,
  OrganizationType,
  PositionStatus,
  SubjectClaim,
  UserStatus,
  UserType,
} from "@iam/contracts-core";
import {
  ADMIN_MODULE_CODES,
  type AdminCapabilitySummary,
  type AdminEmploymentAllowedActions,
} from "@iam/contracts-directory";

export const adminCapabilitySummary = {
  visibleModules: [...ADMIN_MODULE_CODES],
  collectionActions: {
    delegation: { create: { allowed: true, reason: null } },
    user: { create: { allowed: true, reason: null } },
    employment: { create: { allowed: true, reason: null } },
    organization: { createRoot: { allowed: true, reason: null } },
    organizationResponsibility: {
      create: { allowed: true, reason: null },
    },
    position: {
      create: { allowed: true, reason: null },
      edit: { allowed: true, reason: null },
      changeStatus: { allowed: true, reason: null },
      delete: { allowed: true, reason: null },
    },
  },
} satisfies AdminCapabilitySummary;

const deniedAction = {
  allowed: false,
  reason: "ACTION_NOT_GRANTED",
} as const;

const allowedAction = { allowed: true, reason: null } as const;
const stateNotActionableAction = {
  allowed: false,
  reason: "RESOURCE_STATE_NOT_ACTIONABLE",
} as const;

export const hrAdminCapabilitySummary = {
  visibleModules: ["user", "organization", "organizationResponsibility", "position", "employment"],
  collectionActions: {
    delegation: { create: deniedAction },
    user: { create: deniedAction },
    employment: { create: allowedAction },
    organization: { createRoot: deniedAction },
    organizationResponsibility: { create: deniedAction },
    position: {
      create: deniedAction,
      edit: deniedAction,
      changeStatus: deniedAction,
      delete: deniedAction,
    },
  },
} satisfies AdminCapabilitySummary;

export const currentAdminUser = {
  version: 5,
  subjectIdentifier: "00000000-0000-4000-8000-000000000001",
  profile: {
    username: "admin",
    name: "管理员",
  },
  authorization: {
    employments: [],
    roles: ["iam:admin"],
  },
};

export const currentHrAdminUser = {
  version: 5,
  subjectIdentifier: "00000000-0000-4000-8000-000000000002",
  profile: {
    username: "hradmin",
    name: "人事管理员",
  },
  authorization: {
    employments: [],
    roles: ["iam:hr-admin"],
  },
};

export const adminUsers = [
  {
    id: 42,
    username: "zhangsan",
    name: "张三",
    mobile: "13800000000",
    userType: UserType.Formal,
    status: UserStatus.Enable,
    createTime: "2026-01-01T08:00:00.000Z",
  },
  {
    id: 43,
    username: "lisi",
    name: "李四",
    mobile: "13900000000",
    userType: UserType.External,
    status: UserStatus.Pause,
    createTime: "2026-01-02T08:00:00.000Z",
  },
  {
    id: 44,
    username: "wangwu",
    name: "王五",
    mobile: "13700000000",
    userType: UserType.Formal,
    status: UserStatus.Disable,
    createTime: "2026-01-03T08:00:00.000Z",
  },
];

export const adminUserSearchResult = {
  result: adminUsers,
  total: adminUsers.length,
};

export const adminClients = [
  {
    clientCode: "iam-admin",
    clientName: "IAM 管理后台",
    clientSecret: "secret",
    url: "http://localhost:8001/iam-admin",
    status: ClientStatus.Enable,
    description: "管理后台",
    createTime: "2026-01-03T08:00:00.000Z",
    extAttributes: {},
    id: 1,
    isDelete: false,
    updateTime: "2026-01-03T08:00:00.000Z",
    hasSsoSecret: false,
    ssoEnabled: false,
    ssoConfig: {
      protocol: ClientSsoProtocol.CustomSso,
      callbackType: ClientSsoCallbackType.Managed,
      validRedirectUrls: ["http://localhost:8001/iam-admin/*"],
      subjectClaims: [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileUsername],
    },
  },
];

export const adminClientSearchResult = {
  result: adminClients,
  total: adminClients.length,
};

export const adminClientDetail = adminClients[0];

export const adminPositions = [
  {
    id: 1,
    posCode: "FIN-001",
    posName: "财务经理",
    status: PositionStatus.Enable,
    description: "财务岗位",
    memberNumber: 2,
    createTime: "2026-01-04T08:00:00.000Z",
    updateTime: "2026-01-04T08:00:00.000Z",
  },
];

export const adminPositionSearchResult = {
  result: adminPositions,
  total: adminPositions.length,
};

const adminOrganization = {
  id: 1,
  orgCode: "FIN",
  orgName: "财务部",
  orgType: OrganizationType.Department,
  status: OrganizationStatus.Enable,
  level: OrganizationLevel.One,
  parentId: null,
  isVirtual: false,
  isEntity: true,
};

export const adminEmployments = [
  {
    id: 42,
    user: adminUsers[0],
    position: adminPositions[0],
    organization: {
      assignedOrg: adminOrganization,
      fullOrgPath: [adminOrganization],
      companyNodes: [],
    },
    isPrimary: true,
    status: EmploymentStatus.Enable,
    startTime: "2026-01-05",
    endTime: null,
    description: null,
    createTime: "2026-01-05T08:00:00.000Z",
    updateTime: "2026-01-05T08:00:00.000Z",
    roles: ["iam:hr-admin"],

    roleNames: { "iam:hr-admin": "人事管理员" },

    managementPath: "/employments?employmentId=42",
  },
];

export function createHrEmploymentAllowedActions(
  status: EmploymentStatus,
  isPrimary: boolean,
): AdminEmploymentAllowedActions {
  const isOpen = status !== EmploymentStatus.Disable;
  return {
    editDescription: status === EmploymentStatus.Disable ? stateNotActionableAction : allowedAction,
    editPeriod: status === EmploymentStatus.Disable ? stateNotActionableAction : allowedAction,
    pause:
      status === EmploymentStatus.Enable || status === EmploymentStatus.Pending
        ? allowedAction
        : stateNotActionableAction,
    resume: status === EmploymentStatus.Pause ? allowedAction : stateNotActionableAction,
    end: status === EmploymentStatus.Disable ? stateNotActionableAction : allowedAction,
    transfer: isOpen ? allowedAction : stateNotActionableAction,
    setPrimary: isOpen && !isPrimary ? allowedAction : stateNotActionableAction,
    clearPrimary: isOpen && isPrimary ? allowedAction : stateNotActionableAction,
  };
}

export const hrEmploymentAllowedActions = createHrEmploymentAllowedActions(EmploymentStatus.Enable, true);

export const adminEmploymentAllowedActions = {
  editDescription: allowedAction,
  editPeriod: allowedAction,
  pause: allowedAction,
  resume: {
    allowed: false,
    reason: "RESOURCE_STATE_NOT_ACTIONABLE",
  },
  end: allowedAction,
  transfer: allowedAction,
  setPrimary: {
    allowed: false,
    reason: "RESOURCE_STATE_NOT_ACTIONABLE",
  },
  clearPrimary: allowedAction,
} as const;

export const hrAdminEmploymentDetail = {
  ...adminEmployments[0],
  allowedActions: hrEmploymentAllowedActions,
};

export const adminUserDetail = {
  ...adminUsers[0],
  wxId: null,
  orderNum: 0,
  isDelete: false,
  updateTime: "2026-01-05T08:00:00.000Z",
  roles: ["iam:admin"],

  roleNames: { "iam:admin": "系统管理员" },

  employments: adminEmployments.map((employment) => ({
    ...employment,
    allowedActions: createHrEmploymentAllowedActions(employment.status, employment.isPrimary),
  })),
  allowedActions: {
    editProfile: allowedAction,
    resetPassword: allowedAction,
    unlinkWecom: allowedAction,
    changeStatus: allowedAction,
    delete: allowedAction,
    resign: allowedAction,
  },
};

export const hrAdminUserDetail = {
  ...adminUserDetail,
  roles: ["iam:hr-admin"],

  roleNames: { "iam:hr-admin": "人事管理员" },

  allowedActions: {
    editProfile: allowedAction,
    resetPassword: allowedAction,
    unlinkWecom: deniedAction,
    changeStatus: {
      allowed: false,
      reason: "USER_HAS_OUT_OF_SCOPE_OPEN_EMPLOYMENT",
    },
    delete: deniedAction,
    resign: {
      allowed: false,
      reason: "USER_HAS_OUT_OF_SCOPE_OPEN_EMPLOYMENT",
    },
  },
};

export const adminEmploymentSearchResult = {
  result: adminEmployments,
  total: adminEmployments.length,
};

export function responsibilityAllowedActions(status: OrganizationResponsibilityAssignmentStatus) {
  const allowed = { allowed: true, reason: null } as const;
  const unavailable = {
    allowed: false,
    reason: "RESOURCE_STATE_NOT_ACTIONABLE",
  } as const;
  return {
    pause: status === OrganizationResponsibilityAssignmentStatus.Enable ? allowed : unavailable,
    resume: status === OrganizationResponsibilityAssignmentStatus.Pause ? allowed : unavailable,
    end: status === OrganizationResponsibilityAssignmentStatus.Disable ? unavailable : allowed,
  };
}

export const responsibilityAssignment = {
  id: 101,
  typeCode: OrganizationResponsibilityTypeCode.Head,
  targetOrganization: {
    id: 4,
    orgCode: "FIN",
    orgName: "财务部",
    fullPath: [
      { id: 1, orgCode: "ROOT", orgName: "集团" },
      { id: 4, orgCode: "FIN", orgName: "财务部" },
    ],
  },
  holder: {
    employmentId: 42,
    user: { id: 7, name: "张三", username: "zhangsan" },
    organization: {
      id: 3,
      orgCode: "OPS",
      orgName: "运营部",
      fullPath: [
        { id: 1, orgCode: "ROOT", orgName: "集团" },
        { id: 3, orgCode: "OPS", orgName: "运营部" },
      ],
    },
    position: { id: 8, posCode: "OPS-LEAD", posName: "运营负责人" },
  },
  status: OrganizationResponsibilityAssignmentStatus.Enable,
  startTime: "2026-08-20T00:00:00.000Z",
  endTime: null,
  allowedActions: responsibilityAllowedActions(OrganizationResponsibilityAssignmentStatus.Enable),
};
