import OrgDetailPanel from "@admin/pages/organizations/components/OrgDetailPanel";
import {
  OrganizationLevel,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationStatus,
  OrganizationType,
} from "@iam/contracts-core";
import { expect, it, vi } from "vitest";
import { fillField, selectAntdOption } from "~admin/test/mocks/factories";
import {
  adminEmploymentSearchResult,
  responsibilityAssignment as assignment,
  responsibilityAllowedActions,
  supervisingResponsibilityType,
} from "~admin/test/mocks/fixtures";
import { mockAdminRpc, type RpcResolvers, rpcFailure } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { act, fireEvent, render, screen, waitFor, within } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();

const allowed = { allowed: true, reason: null } as const;
const status = OrganizationResponsibilityAssignmentStatus;
const { targetOrganization } = assignment;

function mountOrganization(overrides: RpcResolvers) {
  const rpc = mockAdminRpc({
    "admin.organizationResponsibility.searchAssignments": () => ({ items: [assignment], total: 1 }),
    "admin.organizationResponsibility.detailAssignment": () => assignment,
    "admin.audit.search": () => ({ result: [], total: 0 }),
    "admin.employment.search": () => adminEmploymentSearchResult,
    ...overrides,
  });
  server.use(rpc.handler);
  const view = (org = targetOrganization) => (
    <OrgDetailPanel
      loading={false}
      detail={{
        ...org,
        orgType: OrganizationType.Department,
        status: OrganizationStatus.Enable,
        level: OrganizationLevel.Two,
        parentId: 1,
        businessParentId: 1,
        parentCode: "ROOT",
        parentName: "集团",
        path: `/1/${org.id}`,
        orderNum: 0,
        isVirtual: false,
        isEntity: true,
        isDelete: false,
        isLeaf: true,
        childrenCount: 0,
        employmentCount: 1,
        statusText: "正常",
        createTime: assignment.startTime,
        updateTime: assignment.startTime,
        allowedActions: {
          previewDelete: allowed,
          createChild: allowed,
          edit: allowed,
          changeStatus: allowed,
          delete: allowed,
        },
      }}
      childrenPage={null}
      childrenLoading={false}
      onChildrenPageChange={vi.fn()}
      onEdit={vi.fn()}
      onCreateChild={vi.fn()}
      onSelectChild={vi.fn()}
      onChanged={vi.fn()}
    />
  );
  const rendered = render(view());
  fireEvent.click(screen.getByRole("tab", { name: "责任任命" }));
  return {
    ...rendered,
    showOrganization: (org: typeof targetOrganization) => rendered.rerender(view(org)),
    inputs: (action: string) =>
      rpc.requests.filter(({ procedure }) => procedure.endsWith(action)).map(({ input }) => input),
  };
}

it("refreshes the fixed organization after uncertain creation and submits a retry only on demand", async () => {
  let attempts = 0;
  const { user, inputs } = mountOrganization({
    "admin.organizationResponsibility.createAssignment": () =>
      ++attempts === 1 ? rpcFailure(503, undefined, "网络异常，未自动重试") : { changed: true, result: { id: 102 } },
  });
  await screen.findByRole("button", { name: "详情" });
  const query = { targetOrganizationCode: "FIN", lifecycle: "open", pageNum: 1, pageSize: 20 };
  expect(inputs("searchAssignments")).toEqual([query]);
  fireEvent.click(screen.getByRole("button", { name: /新建责任任命/ }));
  const form = within(await screen.findByRole("dialog"));
  expect(form.queryByLabelText("目标组织")).not.toBeInTheDocument();
  await selectAntdOption(form.getByRole("combobox", { name: "责任类型" }), "分管领导");
  fillField(form.getByRole("combobox", { name: "任职" }), "张三");
  await user.click(await screen.findByTitle(/张三（zhangsan）.*财务经理（FIN-001）/));
  const submit = form.getByRole("button", { name: /确\s*定|提交/ });
  fireEvent.click(submit);
  await waitFor(() => expect(inputs("searchAssignments")).toEqual([query, query]));
  const input = { orgCode: "FIN", typeCode: "supervising", employmentId: 42 };
  expect(inputs("createAssignment")).toEqual([input]);
  expect(submit).toBeVisible();
  await waitFor(() => expect(submit).not.toHaveClass("ant-btn-loading"));
  await user.click(submit);
  await waitFor(() => expect(inputs("searchAssignments")).toEqual([query, query, query]));
  expect(inputs("createAssignment")).toEqual([input, input]);
});

it("refreshes scoped facts and returns to the previous page when its last assignment ends", async () => {
  let current = status.Enable;
  const second = {
    ...assignment,
    id: 102,
    type: supervisingResponsibilityType,
    holder: { ...assignment.holder, user: { ...assignment.holder.user, name: "李四" } },
  };
  const detail = () => ({ ...second, status: current, allowedActions: responsibilityAllowedActions(current) });
  const { inputs, user } = mountOrganization({
    "admin.organizationResponsibility.searchAssignments": ({ pageNum }) => ({
      items: pageNum === 1 ? [assignment] : current === status.Disable ? [] : [detail()],
      total: current === status.Disable ? 20 : 21,
    }),
    "admin.organizationResponsibility.detailAssignment": detail,
    "admin.organizationResponsibility.pauseAssignment": () => {
      current = status.Pause;
      return { changed: true, result: null };
    },
    "admin.organizationResponsibility.endAssignment": () => {
      current = status.Disable;
      return { changed: true, result: null };
    },
  });
  expect(await screen.findByText("张三（zhangsan）")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "页 2" }));
  await screen.findByText("李四（zhangsan）");
  expect(screen.queryByText("张三（zhangsan）")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "详情" }));
  const drawer = within(await screen.findByRole("dialog"));
  await user.click(await drawer.findByRole("button", { name: "暂停任命" }));
  expect(await drawer.findByRole("button", { name: "恢复任命" })).toBeVisible();
  expect(await screen.findByRole("cell", { name: "暂停" })).toBeVisible();
  fireEvent.click(drawer.getByRole("button", { name: "结束任命" }));
  fireEvent.click(await screen.findByRole("button", { name: "确认结束" }));
  expect(await screen.findByText("张三（zhangsan）")).toBeVisible();
  expect(inputs("detailAssignment")).toEqual(Array.from({ length: 3 }, () => ({ orgCode: "FIN", id: 102 })));
  expect(inputs("endAssignment")).toEqual([{ id: 102 }]);
  expect(inputs("pauseAssignment")).toEqual([{ id: 102 }]);
  expect(inputs("searchAssignments")).toEqual(
    [1, 2, 2, 2, 1].map((pageNum) => ({
      targetOrganizationCode: "FIN",
      lifecycle: "open",
      pageNum,
      pageSize: 20,
    })),
  );
});

it("resets pagination on controls and discards detail from a former host", async () => {
  const pending = Promise.withResolvers<typeof assignment>();
  const { inputs, showOrganization, user } = mountOrganization({
    "admin.organizationResponsibility.searchAssignments": ({ targetOrganizationCode }) => ({
      items: targetOrganizationCode === "FIN" ? [assignment] : [],
      total: targetOrganizationCode === "FIN" ? 51 : 0,
    }),
    "admin.organizationResponsibility.detailAssignment": () => pending.promise,
  });
  const query = { targetOrganizationCode: "FIN", lifecycle: "open", pageNum: 1, pageSize: 20 };
  const resized = { ...query, pageSize: 50 };
  const lastQuery = () => inputs("searchAssignments").at(-1);
  await screen.findByRole("button", { name: "详情" });
  fireEvent.click(screen.getByRole("button", { name: "页 2" }));
  await waitFor(() => expect(lastQuery()).toEqual({ ...query, pageNum: 2 }));
  await selectAntdOption(screen.getByRole("combobox", { name: "页码" }), "50 条/页");
  await waitFor(() => expect(lastQuery()).toEqual(resized));
  const search = screen.getByRole("searchbox", { name: "搜索责任用户" });
  fillField(search, "张三");
  await user.type(search, "{Enter}");
  await waitFor(() => expect(lastQuery()).toEqual({ ...resized, userText: "张三" }));
  fireEvent.click(screen.getByRole("button", { name: "页 2" }));
  await waitFor(() => expect(lastQuery()).toEqual({ ...resized, pageNum: 2, userText: "张三" }));
  fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
  await waitFor(() => expect(lastQuery()).toEqual(resized));

  fireEvent.click(screen.getByRole("button", { name: "详情" }));
  await screen.findByRole("dialog");
  await waitFor(() => expect(inputs("detailAssignment")).toEqual([{ orgCode: "FIN", id: 101 }]));
  showOrganization({ ...targetOrganization, id: 8, orgCode: "OPS", orgName: "运营部" });
  await act(async () => pending.resolve(assignment));
  expect(await screen.findByText("无符合条件的责任任命")).toBeVisible();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await waitFor(() => expect(lastQuery()).toEqual({ ...query, targetOrganizationCode: "OPS" }));
});

it("keeps a closed drawer closed when a lifecycle command finishes", async () => {
  const mutation = Promise.withResolvers<{ changed: boolean; result: null }>();
  const { inputs, user } = mountOrganization({
    "admin.organizationResponsibility.pauseAssignment": () => mutation.promise,
  });
  await user.click(await screen.findByRole("button", { name: "详情" }));
  const drawer = within(await screen.findByRole("dialog"));
  await user.click(await drawer.findByRole("button", { name: "暂停任命" }));
  await waitFor(() => expect(inputs("pauseAssignment")).toEqual([{ id: 101 }]));
  await user.click(drawer.getByRole("button", { name: "关闭" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await act(async () => mutation.resolve({ changed: true, result: null }));
  expect(await screen.findByText("责任任命已暂停")).toBeVisible();
  await waitFor(() => expect(inputs("searchAssignments")).toHaveLength(2));
  expect(inputs("detailAssignment")).toEqual([{ orgCode: "FIN", id: 101 }]);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});
