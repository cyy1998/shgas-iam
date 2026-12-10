import { apiClient } from "@admin/lib/api-client";
import { AdminCapabilitySummarySchema } from "@iam/contracts-directory";

export async function getAdminCapabilitySummary() {
  return AdminCapabilitySummarySchema.parse(await apiClient.admin.authorization.capabilitySummary.query({}));
}
