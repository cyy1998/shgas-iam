import TransferModal from "@admin/components/employment/TransferModal";
import { expect, it, vi } from "vitest";
import { hrAdminEmploymentDetail } from "~admin/test/mocks/fixtures";
import { mockAdminRpc } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { fireEvent, render, screen } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();

const assignedOrg = {
  ...hrAdminEmploymentDetail.organization.assignedOrg,
  parentId: -1,
  pathIndex: 0,
  distanceToAssignedOrg: 0,
};
const employment = {
  ...hrAdminEmploymentDetail,
  user: { ...hrAdminEmploymentDetail.user, wxId: null },
  organization: { assignedOrg, fullOrgPath: [assignedOrg], companyNodes: [] },
};

it("blocks an already-open transfer form when authorization is withdrawn", () => {
  const rpc = mockAdminRpc();
  server.use(rpc.handler);
  const view = render(<TransferModal open employment={employment} onOpenChange={vi.fn()} onCommitted={vi.fn()} />);
  view.rerender(
    <TransferModal
      open
      employment={{
        ...employment,
        allowedActions: { ...employment.allowedActions, transfer: { allowed: false, reason: "USER_DISABLED" } },
      }}
      onOpenChange={vi.fn()}
      onCommitted={vi.fn()}
    />,
  );
  const submit = screen.getByRole("button", { name: /确\s*定/ });
  expect(submit).toBeDisabled();
  fireEvent.click(submit);
  expect(rpc.collectMutationRequests()).toEqual([]);
});
