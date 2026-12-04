export const ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS = {
  Pause: "pause",
  Resume: "resume",
  End: "end",
} as const;

export type OrganizationResponsibilityAssignmentLifecycleCommand =
  (typeof ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS)[keyof typeof ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS];
