import type { AuditLogInput } from "@iam/contracts-directory/audit";

export type UserAuditTarget = {
  id: number;
  username: string;
  name?: string | null;
};

export function userAuditTarget(user: UserAuditTarget) {
  return {
    targetType: "user",
    targetId: user.id,
    targetCode: user.username,
    targetName: user.name,
  } satisfies Pick<AuditLogInput, "targetType" | "targetId" | "targetCode" | "targetName">;
}
