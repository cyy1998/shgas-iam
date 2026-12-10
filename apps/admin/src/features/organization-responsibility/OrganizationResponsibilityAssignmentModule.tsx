import { useAccess } from "@admin/app/access";
import { useState } from "react";
import OrganizationResponsibilityAssignmentDetailDrawer from "./internal/OrganizationResponsibilityAssignmentDetailDrawer";
import OrganizationResponsibilityAssignmentFormModal from "./internal/OrganizationResponsibilityAssignmentFormModal";
import OrganizationResponsibilityAssignmentTable from "./internal/OrganizationResponsibilityAssignmentTable";
import type { AssignmentHost } from "./internal/types";
import { useOrganizationResponsibilityAssignments } from "./internal/useOrganizationResponsibilityAssignments";
import { useOrganizationResponsibilityTypes } from "./useOrganizationResponsibilityTypes";

export type { OrganizationResponsibilityAssignmentState } from "./internal/types";

export default function OrganizationResponsibilityAssignmentModule({ host }: { host: AssignmentHost }) {
  const access = useAccess();
  const typeCatalog = useOrganizationResponsibilityTypes();
  const { types, loading: typesLoading, error: typesError, reload: reloadTypes } = typeCatalog;
  const { fixedTarget, table, drawer, reloadList, reloadFirstPage } = useOrganizationResponsibilityAssignments(host);
  const [createOpen, setCreateOpen] = useState(false);

  return (
    <>
      <OrganizationResponsibilityAssignmentTable
        {...table}
        fixedTarget={fixedTarget}
        typeCatalog={typeCatalog}
        reloadList={reloadList}
        onCreate={access.canCreateOrganizationResponsibility ? () => setCreateOpen(true) : undefined}
      />
      {access.canCreateOrganizationResponsibility && (
        <OrganizationResponsibilityAssignmentFormModal
          open={createOpen}
          orgCode={fixedTarget}
          types={types}
          typesLoading={typesLoading}
          typesError={typesError}
          onRetryTypes={() => void reloadTypes()}
          onOpenChange={setCreateOpen}
          onFailure={async () => {
            await Promise.all([reloadList(), reloadTypes()]);
          }}
          onSuccess={() => void reloadFirstPage()}
        />
      )}
      <OrganizationResponsibilityAssignmentDetailDrawer
        {...drawer}
        canAccessAudit={access.canAccessAudit}
        focusTriggerAfterClose={!createOpen}
      />
    </>
  );
}
