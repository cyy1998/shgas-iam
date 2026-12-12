import {
  EmploymentStatus,
  OrganizationLevel,
  OrganizationStatus,
  OrganizationType,
  PositionStatus,
  UserStatus,
  UserType,
} from "@iam/contracts-core";

export const employmentFixtureDate = new Date("2026-12-01T00:00:00Z");
const timestamps = { createTime: employmentFixtureDate, updateTime: employmentFixtureDate };

export const employmentUser = {
  id: 1,
  subjectIdentifier: "00000000-0000-4000-8000-000000000001",
  username: "worker",
  name: "Worker",
  wxId: null,
  mobile: null,
  password: null,
  orderNum: 0,
  userType: UserType.Formal,
  accessVersion: 0,
  status: UserStatus.Enable,
  isDelete: false,
  customAttributes: {},
  ...timestamps,
};

export const employmentOrganization = {
  id: 2,
  orgCode: "TEAM",
  orgName: "Team",
  level: OrganizationLevel.One,
  orgType: OrganizationType.Department,
  status: OrganizationStatus.Enable,
  parentId: -1,
  businessParentId: -1,
  path: "/2",
  orderNum: 0,
  isVirtual: false,
  isEntity: true,
  isDelete: false,
  customAttributes: {},
  ...timestamps,
};

export const employmentPosition = {
  id: 3,
  posCode: "DEV",
  posName: "Developer",
  status: PositionStatus.Enable,
  description: null,
  isDelete: false,
  customAttributes: {},
  ...timestamps,
};

export const employmentRecord = {
  id: 4,
  userId: 1,
  orgId: 2,
  posId: 3,
  isPrimary: false,
  status: EmploymentStatus.Enable,
  startTime: "2026-01-01",
  endTime: null,
  description: null,
  isDelete: false,
  ...timestamps,
};
