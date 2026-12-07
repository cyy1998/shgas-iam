import EmploymentDetailDrawer from "@admin/pages/employments/components/EmploymentDetailDrawer";
import { EmploymentStatus } from "@iam/contracts-core";
import { message } from "antd";
import { expect, it, vi } from "vitest";
import { confirmModal, fillField, findModal } from "~admin/test/mocks/factories";
import { createHrEmploymentAllowedActions, hrAdminEmploymentDetail } from "~admin/test/mocks/fixtures";
import { rpcFailure } from "~admin/test/mocks/rpc";
import { mockScopedManagement } from "~admin/test/mocks/scoped-management";
import { act, fireEvent, render, screen, waitFor, within } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();

async function openDetail(onChanged?: () => void) {
  render(<EmploymentDetailDrawer open employmentId={42} onClose={() => {}} onChanged={onChanged} />);
  const drawer = within(await screen.findByRole("dialog"));
  await drawer.findByRole("region", { name: "基本信息" });
  return drawer;
}

it("rereads lifecycle and primary facts after no-ops and changes without replay", {
  timeout: 10000,
}, async () => {
  let isPrimary = true;
  let status = EmploymentStatus.Enable;
  let attempt = 0;
  const run = (apply: () => void) => () => {
    if (++attempt % 2) return { changed: false, result: null };
    apply();
    return { changed: true, result: null };
  };
  const rpc = mockScopedManagement({
    "admin.employment.detail": () => ({
      ...hrAdminEmploymentDetail,
      status,
      isPrimary,
      description: `回读 ${attempt}`,
      allowedActions: createHrEmploymentAllowedActions(status, isPrimary),
    }),
    "admin.employment.clearPrimary": run(() => {
      isPrimary = false;
    }),
    "admin.employment.setPrimary": run(() => {
      isPrimary = true;
    }),
    "admin.employment.pause": run(() => {
      status = EmploymentStatus.Pause;
    }),
    "admin.employment.resume": run(() => {
      status = EmploymentStatus.Enable;
    }),
    "admin.employment.end": run(() => {
      status = EmploymentStatus.Disable;
    }),
  });
  const drawer = await openDetail();
  const commands = [
    { name: "取消主岗", title: "取消 张三 的主任职？", confirm: "取消主岗", command: "clearPrimary" },
    { name: "设主岗", title: "将 张三 的主岗设为 财务经理？", confirm: "设为主岗", command: "setPrimary" },
    { name: /^暂\s*停$/, title: "确认暂停该任职？", confirm: "暂停任职", command: "pause" },
    { name: /^恢\s*复$/, command: "resume" },
    { name: /^结\s*束$/, title: "确认结束该任职？", confirm: "结束任职", command: "end" },
  ] as const;
  let mutations = 0;
  for (const step of commands) {
    for (const changed of [false, true]) {
      await act(async () => message.destroy());
      fireEvent.click(drawer.getByRole("button", { name: step.name }));
      if ("title" in step) {
        if (step.command === "pause") expect(await screen.findByText(/启用中的责任任命也会一并暂停/)).toBeVisible();
        expect(rpc.collectMutationRequests()).toHaveLength(mutations);
        await confirmModal(step.title, step.confirm);
      }
      mutations++;
      expect(await drawer.findByText(`回读 ${mutations}`)).toBeVisible();
      if (!changed) {
        expect(await screen.findByText("无需修改")).toBeVisible();
        expect(drawer.getByRole("button", { name: step.name })).toBeEnabled();
      }
      expect(rpc.collectMutationRequests()).toHaveLength(mutations);
      expect(rpc.collectMutationRequests().at(-1)).toMatchObject({
        procedure: `admin.employment.${step.command}`,
        input: step.command === "resume" ? { id: 42, expectedAncestorOrgCode: "FIN" } : { id: 42 },
      });
    }
  }
  expect(drawer.queryByRole("button", { name: /^编\s*辑$/ })?.matches(":enabled") ?? false).toBe(false);
});

it("acknowledges a saved employment when refresh fails", async () => {
  let wrote = false;
  const rpc = mockScopedManagement({
    "admin.employment.detail": () => (wrote ? rpcFailure(503, undefined, "详情暂不可用") : hrAdminEmploymentDetail),
    "admin.employment.update": () => {
      wrote = true;
      return { changed: true, result: null };
    },
  });
  const onChanged = vi.fn();
  const drawer = await openDetail(onChanged);
  fireEvent.click(drawer.getByRole("button", { name: /^编\s*辑$/ }));
  fillField(drawer.getByRole("textbox", { name: "备注" }), "已保存");
  fireEvent.click(drawer.getByRole("button", { name: /^保\s*存$/ }));
  expect(await screen.findByText(/任职已保存，但详情刷新失败/)).toBeVisible();
  expect(drawer.queryByRole("textbox", { name: "备注" })).not.toBeInTheDocument();
  expect(onChanged).toHaveBeenCalledOnce();
  expect(rpc.collectMutationRequests()).toHaveLength(1);
  expect(rpc.requests.filter(({ procedure }) => procedure === "admin.employment.detail")).toHaveLength(2);
});

it("retries an unavailable detail and refreshes the list after a committed lifecycle change", async () => {
  let detailAvailable = false;
  const rpc = mockScopedManagement({
    "admin.employment.detail": () =>
      detailAvailable ? hrAdminEmploymentDetail : rpcFailure(503, undefined, "任职详情暂不可用"),
    "admin.employment.pause": () => {
      detailAvailable = false;
      return { changed: true, result: null };
    },
  });
  const onChanged = vi.fn();
  const { user } = render(<EmploymentDetailDrawer open employmentId={42} onClose={() => {}} onChanged={onChanged} />);
  const drawer = within(await screen.findByRole("dialog"));
  const error = await drawer.findByRole("alert");
  expect(error).toHaveTextContent("雇佣详情加载失败");
  detailAvailable = true;
  await user.click(within(error).getByRole("button", { name: /重\s*试/ }));
  expect(await drawer.findByRole("region", { name: "基本信息" })).toBeVisible();
  expect(drawer.queryByRole("alert")).not.toBeInTheDocument();

  await user.click(drawer.getByRole("button", { name: /^暂\s*停$/ }));
  const confirm = await findModal("确认暂停该任职？");
  expect(confirm.getByText(/财务经理/)).toBeVisible();
  expect(confirm.getByText(/财务经理/)).toHaveTextContent(hrAdminEmploymentDetail.organization.assignedOrg.orgName);
  await confirmModal("确认暂停该任职？", "暂停任职");
  expect(await drawer.findByRole("alert")).toHaveTextContent("操作已完成，但详情刷新失败");
  await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
  expect(rpc.collectMutationRequests()).toHaveLength(1);
});
