type EmploymentOrganization = {
  fullOrgPath?: readonly { orgName: string }[] | null;
  assignedOrg?: { orgName: string } | null;
};

export function formatEmploymentOrgPath(
  organization: EmploymentOrganization | null | undefined,
  fallback = "—",
): string {
  const path = organization?.fullOrgPath?.map((node) => node.orgName).join(" / ");
  return path || organization?.assignedOrg?.orgName || fallback;
}

type Position = { posName: string; posCode: string };
type Employment = {
  id: number;
  user: { name: string; username: string };
  organization: EmploymentOrganization | null;
  position: Position;
};

export function formatEmploymentOptionWithoutId({ id, user, organization, position }: Employment) {
  return {
    label: `${user.name}（${user.username}） / ${formatEmploymentOrgPath(organization, "")} / ${position.posName}（${position.posCode}）`,
    value: id,
  };
}

export function formatEmploymentOption(employment: Employment) {
  const { label, value } = formatEmploymentOptionWithoutId(employment);
  return { label: `${label} / #${value}`, value };
}

export function formatActivePositionOption({ posName, posCode }: Position) {
  return { label: `${posName} (${posCode})`, value: posCode };
}
