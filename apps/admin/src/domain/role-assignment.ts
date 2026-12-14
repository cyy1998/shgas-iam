import { RoleAssignmentTargetType } from "@iam/contracts-core";

export type ClientOptionSource = {
  clientCode?: string;
  clientName?: string;
  value?: string;
  label?: string;
};

type AssignmentFormValues = {
  orgCode?: string;
  includeDescendants?: boolean;
  posCode?: string;
  employmentId?: number;
  targetType?: RoleAssignmentTargetType;
};

export const roleAssignmentTargetTypeOptions = [
  { label: "组织", value: RoleAssignmentTargetType.Organization },
  { label: "岗位", value: RoleAssignmentTargetType.Position },
  { label: "任职", value: RoleAssignmentTargetType.Employment },
];

function uniqueOptions(options: { value: string; label: string }[]) {
  const seen = new Set<string>();
  return options.filter((option) => {
    if (seen.has(option.value)) return false;
    seen.add(option.value);
    return true;
  });
}

export function formatClientOption(client: ClientOptionSource) {
  const clientCode = client.clientCode ?? client.value ?? "";
  const clientName = client.clientName ?? client.label ?? clientCode;
  return {
    label: clientName === clientCode ? clientCode : `${clientName}（${clientCode}）`,
    value: clientCode,
  };
}

export function formatPositionOption(position: { posName: string; posCode: string }) {
  return {
    label: `${position.posName}（${position.posCode}）`,
    value: position.posCode,
  };
}

export function formatClientOptions(clients: readonly ClientOptionSource[], selectedClient?: ClientOptionSource) {
  return uniqueOptions(
    [...(selectedClient ? [formatClientOption(selectedClient)] : []), ...clients.map(formatClientOption)].filter(
      (option) => option.value !== "",
    ),
  );
}

export function normalizeAssignmentCreateInput(values: AssignmentFormValues) {
  if (values.targetType === RoleAssignmentTargetType.Position) {
    return {
      targetType: RoleAssignmentTargetType.Position,
      posCode: values.posCode,
    };
  }
  if (values.targetType === RoleAssignmentTargetType.Employment) {
    return {
      targetType: RoleAssignmentTargetType.Employment,
      employmentId: values.employmentId,
    };
  }
  return {
    targetType: RoleAssignmentTargetType.Organization,
    orgCode: values.orgCode,
    includeDescendants: values.includeDescendants ?? true,
  };
}
