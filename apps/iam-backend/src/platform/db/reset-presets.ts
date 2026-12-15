import { OrganizationResponsibilityAssignmentCardinality } from "@iam/contracts-core";
import { SYSTEM_CONFIG_DEFAULTS, SYSTEM_CONFIG_SECTION_KEYS } from "@iam/contracts-directory";

export const defaultResponsibilityTypes = [
  {
    code: "head",
    name: "负责人",
    description: "对目标组织承担负责人责任。",
    assignmentCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
    displayOrder: 10,
  },
  {
    code: "supervising",
    name: "分管领导",
    description: "对目标组织承担分管领导责任。",
    assignmentCardinality: OrganizationResponsibilityAssignmentCardinality.Multiple,
    displayOrder: 20,
  },
];

export const defaultSystemConfigSections = SYSTEM_CONFIG_SECTION_KEYS.map((sectionKey) => ({
  sectionKey,
  value: SYSTEM_CONFIG_DEFAULTS[sectionKey],
  version: 1,
}));
