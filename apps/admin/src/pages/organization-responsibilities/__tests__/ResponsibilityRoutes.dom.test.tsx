import EmploymentResponsibilitySummary from "@admin/components/organization-responsibility/EmploymentResponsibilitySummary";
import OrganizationResponsibilityAssignmentsPage from "@admin/pages/organization-responsibilities/OrganizationResponsibilityAssignmentsPage";
import OrganizationResponsibilityTypeCatalogPage from "@admin/pages/organization-responsibilities/OrganizationResponsibilityTypeCatalogPage";
import {
  OrganizationLevel,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationStatus,
  OrganizationType,
} from "@iam/contracts-core";
import { expect, it } from "vitest";
import { selectAntdOption } from "~admin/test/mocks/factories";
import {
  adminEmploymentSearchResult,
  responsibilityAssignment as assignment,
  responsibilityAllowedActions,
  responsibilityTypes,
  supervisingResponsibilityType,
} from "~admin/test/mocks/fixtures";
import { mockAdminRpc, mockCurrentAdminUser, type RpcResolvers, rpcFailure } from "~admin/test/mocks/rpc";
import { mockScopedManagement } from "~admin/test/mocks/scoped-management";
import { server } from "~admin/test/mocks/server";
import { act, fireEvent, render, screen, setTestAccess, waitFor, within } from "~admin/test/render";
import { registerAdminAppLifecycle, renderAdminApp } from "~admin/test/render-app";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();
registerAdminAppLifecycle();
const path = "/iam-admin/organization-responsibilities/assignments";

const targetOrganization = {
  id: 4,
  orgCode: "FIN",
  orgName: "财务部",
  orgType: OrganizationType.Department,
  status: OrganizationStatus.Enable,
  level: OrganizationLevel.Two,
  parentId: 1,
  isLeaf: true,
  fullPath: [
    { id: 1, orgCode: "ROOT", orgName: "集团" },
    { id: 4, orgCode: "FIN", orgName: "财务部" },
  ],
  pathText: "集团 / 财务部",
  selectable: true,
};

it("restores a trimmed user search on remount, supports an empty result and clears the URL filter", async () => {
  const second = {
    ...assignment,
    id: 102,
    type: supervisingResponsibilityType,
    holder: {
      ...assignment.holder,
      employmentId: 43,
      user: { id: 8, name: "李四", username: "lisi", isDelete: false },
    },
  };
  const rpc = mockAdminRpc({
    "admin.organization.selector": () => [targetOrganization],
    "admin.organizationResponsibility.searchAssignments": ({ userText }) => {
      const items = userText === "李四" ? [second] : userText ? [] : [assignment, second];
      return { items, total: items.length, nextCursor: null };
    },
  });
  server.use(mockCurrentAdminUser(), rpc.handler);
  const app = renderAdminApp(path);
  const input = () => screen.getByRole("searchbox", { name: "搜索责任用户" });
  await screen.findByRole("row", { name: /张三（zhangsan）/ });
  fireEvent.change(input(), { target: { value: " 李四 " } });
  await app.user.type(input(), "{Enter}");
  await screen.findByRole("row", { name: /李四（lisi）/ });
  expect(screen.queryByRole("row", { name: /张三（zhangsan）/ })).not.toBeInTheDocument();
  const { search } = app.router.state.location;
  expect(new URLSearchParams(search).get("user")).toBe("李四");
  app.unmount();

  const reopened = renderAdminApp(path + search);
  expect(await screen.findByRole("searchbox", { name: "搜索责任用户" })).toHaveValue("李四");
  fireEvent.change(input(), { target: { value: " no-match " } });
  await reopened.user.type(input(), "{Enter}");
  expect(await screen.findByText("无符合条件的责任任命")).toBeVisible();
  await reopened.user.click(screen.getByRole("button", { name: "清除筛选" }));
  await waitFor(() => expect(screen.getAllByRole("button", { name: "详情" })).toHaveLength(2));
  expect(new URLSearchParams(reopened.router.state.location.search).has("user")).toBe(false);
  const last = rpc.requests.filter(({ procedure }) => procedure.endsWith("searchAssignments")).at(-1);
  expect(last?.input).not.toHaveProperty("userText");
});

it("selects a real organization and Employment in the global create form", { timeout: 15000 }, async () => {
  const enabledType = { ...supervisingResponsibilityType, code: "risk_reviewer", name: "风险核查员" };
  const retiredType = { ...supervisingResponsibilityType, code: "legacy_reviewer", name: "旧核查员", enabled: false };
  const { user, inputs } = mountAssignments("", {
    "admin.organizationResponsibility.listTypes": () => [enabledType, retiredType],
    "admin.organizationResponsibility.searchAssignments": () => ({ items: [], total: 0 }),
    "admin.employment.search": () => adminEmploymentSearchResult,
    "admin.organizationResponsibility.createAssignment": () => ({ changed: true, result: { id: 102 } }),
  });
  fireEvent.click(await screen.findByRole("button", { name: /新建责任任命/ }));
  const dialog = within(await screen.findByRole("dialog"));
  const [target, type, employment] = dialog.getAllByRole("combobox");
  await user.click(target);
  await user.click(await screen.findByText("财务部 (FIN)", { exact: true }));
  fireEvent.mouseDown(type);
  expect(await screen.findByTitle("风险核查员", { exact: true })).toBeVisible();
  expect(screen.queryByTitle("旧核查员", { exact: true })).not.toBeInTheDocument();
  fireEvent.click(screen.getByTitle("风险核查员", { exact: true }));
  fireEvent.change(employment, { target: { value: "张三" } });
  const option = await screen.findByTitle(/张三（zhangsan）.*财务部.*财务经理（FIN-001）/, {}, { timeout: 5000 });
  expect(dialog.queryByText(/任职 ID|#42/)).not.toBeInTheDocument();
  fireEvent.click(option);
  fireEvent.click(dialog.getByRole("button", { name: /确\s*定|提交/ }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(await screen.findByText("责任任命已创建")).toBeVisible();
  expect(inputs("createAssignment")).toEqual([{ orgCode: "FIN", typeCode: "risk_reviewer", employmentId: 42 }]);
  await waitFor(() => expect(inputs("searchAssignments")).toHaveLength(2));
});

it.each(["?employment=oops&assignment=0", "?type=Invalid-Code"])(
  "rejects malformed assignment link %s without loading a wider scope",
  async (search) => {
    const rpc = mockScopedManagement();
    renderAdminApp(path + search);
    expect(await screen.findByText("责任任命链接参数无效")).toBeVisible();
    expect(rpc.requests.map(({ procedure }) => procedure)).toEqual(["admin.authorization.capabilitySummary"]);
  },
);

it("restores a custom type link and filters historical assignments by a disabled type", async () => {
  const current = { ...supervisingResponsibilityType, code: "risk_reviewer", name: "风险核查员" };
  const retired = { ...current, code: "legacy_reviewer", name: "旧核查员", enabled: false };
  const { inputs, router } = mountAssignments("?type=risk_reviewer", {
    "admin.organizationResponsibility.listTypes": () => [current, retired],
    "admin.organizationResponsibility.searchAssignments": ({ typeCode }) => ({
      items: [{ ...assignment, type: typeCode === retired.code ? retired : current }],
      total: 1,
    }),
  });
  expect(await screen.findByRole("cell", { name: "风险核查员（risk_reviewer）" })).toBeVisible();
  expect(inputs("searchAssignments").at(-1)).toMatchObject({ typeCode: "risk_reviewer" });
  await selectAntdOption(screen.getByRole("combobox", { name: "责任类型" }), "旧核查员（已停用）");
  expect(await screen.findByRole("cell", { name: "旧核查员（legacy_reviewer）" })).toBeVisible();
  expect(inputs("searchAssignments").at(-1)).toMatchObject({ typeCode: "legacy_reviewer" });
  expect(new URLSearchParams(router.state.location.search).get("type")).toBe("legacy_reviewer");
});

it("keeps assignments readable after a catalog load error and blocks creation when all types are disabled", async () => {
  let available = false;
  const { user, inputs } = mountAssignments("", {
    "admin.organizationResponsibility.listTypes": () =>
      available ? [{ ...supervisingResponsibilityType, enabled: false }] : rpcFailure(503),
  });
  expect(await screen.findByRole("cell", { name: "负责人（head）" })).toBeVisible();
  expect(await screen.findByRole("button", { name: "责任类型加载失败，重试" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "新建责任任命" }));
  const dialog = within(await screen.findByRole("dialog"));
  available = true;
  await user.click(dialog.getByRole("button", { name: "责任类型加载失败，重试" }));
  expect(await dialog.findByText("暂无启用的责任类型。")).toBeVisible();
  expect(dialog.getByRole("combobox", { name: "责任类型" })).toBeDisabled();
  expect(dialog.getByRole("button", { name: /确\s*定|提交/ })).toBeDisabled();
  expect(inputs("createAssignment")).toEqual([]);
});

it("keeps the two directories readable under HR and issues no requests for denied modules", async () => {
  const rpc = mockScopedManagement();
  const { router } = renderAdminApp("/iam-admin/organization-responsibilities/types");
  expect(await screen.findByRole("cell", { name: "head" })).toBeVisible();
  expect(screen.queryByRole("button", { name: /新建责任类型/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("columnheader", { name: "操作" })).not.toBeInTheDocument();
  expect(within(screen.getByRole("table")).queryByRole("button")).not.toBeInTheDocument();
  await act(async () => router.navigate("/organization-responsibilities/assignments"));
  expect(await screen.findByText("无符合条件的责任任命")).toBeVisible();
  expect(screen.getByRole("button", { name: "新建责任任命" })).toBeVisible();
  await act(async () => router.navigate("/clients"));
  expect(await screen.findByText("抱歉，你无权访问该页面")).toBeVisible();
  expect(rpc.collectMutationRequests()).toEqual([]);
  expect(
    rpc.requests.filter(({ procedure }) => /^admin\.(client|role|sessionManagement|audit)\./.test(procedure)),
  ).toEqual([]);
});

const enabled = OrganizationResponsibilityAssignmentStatus.Enable;
const paused = OrganizationResponsibilityAssignmentStatus.Pause;
const ended = OrganizationResponsibilityAssignmentStatus.Disable;

function mountAssignments(search: string, overrides: RpcResolvers) {
  const rpc = mockAdminRpc({
    "admin.organization.selector": () => [targetOrganization],
    "admin.organizationResponsibility.searchAssignments": () => ({ items: [assignment], total: 41 }),
    "admin.organizationResponsibility.detailAssignment": () => assignment,
    "admin.audit.search": () => ({ result: [], total: 0 }),
    ...overrides,
  });
  server.use(rpc.handler);
  return {
    ...render(<OrganizationResponsibilityAssignmentsPage />, { initialEntry: path.replace("/iam-admin", "") + search }),
    inputs: (action: string) =>
      rpc.requests.filter(({ procedure }) => procedure.endsWith(action)).map(({ input }) => input),
  };
}

it("preserves page and filters in the detail link, then resets the page when filters change", async () => {
  const { router, inputs, user } = mountAssignments("?target=FIN&employment=42&user=张三&page=2&pageSize=10", {
    "admin.audit.search": () => ({ result: [], total: 0 }),
  });
  const scoped = { targetOrganizationCode: "FIN", employmentId: 42, userText: "张三" };
  expect(await screen.findByText("财务部 (FIN)")).toBeVisible();
  const search = screen.getByRole("searchbox", { name: "搜索责任用户" });
  fireEvent.change(search, { target: { value: "未提交的搜索" } });
  fireEvent.click(await screen.findByRole("button", { name: "详情" }));
  const details = within(await screen.findByRole("dialog"));
  expect(await details.findByText("财务部（FIN）")).toBeVisible();
  expect(details.queryByText(/#101|#42|任职 ID/)).not.toBeInTheDocument();
  expect(Object.fromEntries(new URLSearchParams(router.state.location.search))).toMatchObject({
    target: "FIN",
    employment: "42",
    user: "张三",
    page: "2",
    pageSize: "10",
    assignment: "101",
  });
  expect(inputs("detailAssignment")).toEqual([{ id: 101 }]);
  expect(inputs("searchAssignments").at(-1)).toEqual({ ...scoped, lifecycle: "open", pageNum: 2, pageSize: 10 });
  fireEvent.click(details.getByRole("tab", { name: "操作日志" }));
  await waitFor(() =>
    expect(inputs("audit.search")).toMatchObject([
      { conditions: { targetType: "organization_responsibility_assignment", targetId: 101 } },
    ]),
  );
  fireEvent.click(details.getByRole("button", { name: "关闭" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.getByRole("searchbox", { name: "搜索责任用户" })).toBe(search);
  expect(search).toHaveValue("未提交的搜索");
  expect(inputs("searchAssignments")).toHaveLength(1);
  expect(new URLSearchParams(router.state.location.search).get("page")).toBe("2");

  fireEvent.click(screen.getByRole("button", { name: "页 3" }));
  await waitFor(() => expect(inputs("searchAssignments").at(-1)).toMatchObject({ pageNum: 3, pageSize: 10 }));
  expect(new URLSearchParams(router.state.location.search).get("page")).toBe("3");
  await act(async () => router.navigate("?target=FIN&employment=42&user=zhangsan&pageSize=50"));
  await waitFor(() =>
    expect(inputs("searchAssignments").at(-1)).toMatchObject({ userText: "zhangsan", pageNum: 1, pageSize: 50 }),
  );
  expect(search).toHaveValue("zhangsan");
  await act(async () => router.navigate("?target=FIN&employment=42&user=张三&page=2&pageSize=10"));
  await waitFor(() => expect(inputs("searchAssignments").at(-1)).toMatchObject({ pageNum: 2, pageSize: 10 }));

  await selectAntdOption(screen.getByRole("combobox", { name: "责任类型" }), "分管领导");
  const filtered = { ...scoped, typeCode: "supervising", pageNum: 1, pageSize: 10 };
  await waitFor(() => expect(inputs("searchAssignments").at(-1)).toEqual({ ...filtered, lifecycle: "open" }));
  await selectAntdOption(screen.getByRole("combobox", { name: "生命周期" }), "已结束");
  await waitFor(() => expect(inputs("searchAssignments").at(-1)).toEqual({ ...filtered, lifecycle: "ended" }));
  screen.getByRole("button", { name: "清除任职筛选" }).focus();
  await user.keyboard("{Enter}");
  await waitFor(() =>
    expect(inputs("searchAssignments").at(-1)).toEqual({
      targetOrganizationCode: "FIN",
      userText: "张三",
      typeCode: "supervising",
      lifecycle: "ended",
      pageNum: 1,
      pageSize: 10,
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
  await waitFor(() =>
    expect(inputs("searchAssignments").at(-1)).toEqual({ lifecycle: "open", pageNum: 1, pageSize: 10 }),
  );
  expect(new URLSearchParams(router.state.location.search).get("pageSize")).toBe("10");
});

it("rejects an ended detail linked under open filters", async () => {
  mountAssignments("?target=FIN&employment=42&type=head&assignment=101", {
    "admin.organizationResponsibility.detailAssignment": () => ({ ...assignment, status: ended }),
  });
  const drawer = within(await screen.findByRole("dialog"));
  expect(await drawer.findByText("任命不属于当前链接筛选范围")).toBeVisible();
  expect(drawer.queryByRole("tab")).not.toBeInTheDocument();
});

it.each([true, false])(
  "refreshes assignment actions and facts after each lifecycle command (changed=%s)",
  async (changed) => {
    let status = enabled;
    const result = { changed, result: null };
    const detail = () => ({
      ...assignment,
      status,
      endTime: status === ended ? "2026-08-20T08:00:00.000Z" : null,
      allowedActions: responsibilityAllowedActions(status),
    });
    const { inputs } = mountAssignments("?lifecycle=open&assignment=101", {
      "admin.organizationResponsibility.detailAssignment": detail,
      "admin.organizationResponsibility.searchAssignments": () =>
        status === ended ? { items: [], total: 0 } : { items: [detail()], total: 1 },
      "admin.organizationResponsibility.pauseAssignment": () => {
        status = paused;
        return result;
      },
      "admin.organizationResponsibility.resumeAssignment": () => {
        status = enabled;
        return result;
      },
      "admin.organizationResponsibility.endAssignment": () => {
        status = ended;
        return result;
      },
      "admin.audit.search": () => ({ result: [], total: 0 }),
    });
    const drawer = within(await screen.findByRole("dialog"));
    const button = (name: string) => drawer.findByRole("button", { name });
    fireEvent.click(await button("暂停任命"));
    expect(await screen.findByText(changed ? "责任任命已暂停" : "无需修改")).toBeVisible();
    expect(await screen.findByRole("cell", { name: "暂停" })).toBeVisible();
    fireEvent.click(await button("恢复任命"));
    if (changed) expect(await screen.findByText("责任任命已恢复")).toBeVisible();
    else await waitFor(() => expect(screen.getAllByText("无需修改").length).toBeGreaterThanOrEqual(2));
    expect(await screen.findByRole("cell", { name: "启用" })).toBeVisible();
    fireEvent.click(await button("结束任命"));
    expect(await screen.findByText(/结束后不可恢复/)).toBeVisible();
    expect(screen.getByText("目标组织：财务部（FIN）")).toBeVisible();
    expect(screen.getByText(/责任类型：.*head/)).toBeVisible();
    expect(screen.getByText(/持有人：张三（zhangsan）/)).toBeVisible();
    expect(inputs("endAssignment")).toEqual([]);
    fireEvent.click(await screen.findByRole("button", { name: "确认结束" }));
    expect(await screen.findByText("无符合条件的责任任命")).toBeVisible();
    if (changed) expect(await screen.findByText("责任任命已结束")).toBeVisible();
    else expect(await screen.findAllByText("无需修改")).not.toHaveLength(0);
    for (const name of ["暂停任命", "恢复任命", "结束任命"]) {
      expect(drawer.queryByRole("button", { name })).not.toBeInTheDocument();
    }
    for (const command of ["pauseAssignment", "resumeAssignment", "endAssignment"]) {
      expect(inputs(command)).toEqual([{ id: 101 }]);
    }
    expect(inputs("searchAssignments")).toHaveLength(4);
    expect(inputs("detailAssignment")).toHaveLength(4);
    await waitFor(() => expect(inputs("audit.search")).toHaveLength(4));
  },
);

it("uses only granted lifecycle actions and drops stale detail when a retry loses scope", async () => {
  setTestAccess({ canAccessOrganizationResponsibility: true, canCreateOrganizationResponsibility: true });
  let attempts = 0;
  const actions = responsibilityAllowedActions(paused);
  const { inputs } = mountAssignments("?lifecycle=all&assignment=101", {
    "admin.organizationResponsibility.searchAssignments": () =>
      attempts === 2 ? { items: [], total: 0 } : { items: [assignment], total: 1 },
    "admin.organizationResponsibility.detailAssignment": () =>
      attempts === 2
        ? rpcFailure(404, undefined, "责任任命不存在")
        : { ...assignment, allowedActions: { ...actions, end: actions.pause } },
    "admin.organizationResponsibility.resumeAssignment": () =>
      rpcFailure(++attempts === 1 ? 503 : 404, undefined, attempts === 1 ? "暂时无法恢复" : "范围已撤销"),
  });
  const drawer = within(await screen.findByRole("dialog"));
  const resume = () => drawer.findByRole("button", { name: "恢复任命" });
  await resume();
  expect(screen.getByRole("button", { name: /新建责任任命/ })).toBeVisible();
  expect(drawer.queryByRole("tab", { name: "操作日志" })).not.toBeInTheDocument();
  expect(drawer.queryByRole("button", { name: /暂停任命|结束任命/ })).not.toBeInTheDocument();
  fireEvent.click(await resume());
  expect(await screen.findByText("责任任命服务异常，已刷新权威状态")).toBeVisible();
  await waitFor(() => expect(inputs("detailAssignment")).toEqual([{ id: 101 }, { id: 101 }]));
  expect(drawer.getByText("张三（zhangsan）")).toBeVisible();
  expect(inputs("resumeAssignment")).toEqual([{ id: 101 }]);
  fireEvent.click(await resume());
  expect(await drawer.findByText("责任任命不存在")).toBeVisible();
  expect(drawer.queryByText("张三（zhangsan）")).not.toBeInTheDocument();
  expect(drawer.queryByRole("button", { name: "恢复任命" })).not.toBeInTheDocument();
  expect(inputs("resumeAssignment")).toEqual([{ id: 101 }, { id: 101 }]);
  expect(inputs("searchAssignments")).toHaveLength(3);
});

it("shows deleted references in ended history without exposing lifecycle actions", async () => {
  const history = {
    ...assignment,
    status: ended,
    allowedActions: responsibilityAllowedActions(ended),
    endTime: "2026-08-20T08:00:00.000Z",
  };
  const deleted = {
    ...history,
    id: 102,
    targetOrganization: {
      ...history.targetOrganization,
      isDelete: true,
      fullPath: history.targetOrganization.fullPath.map((node) => ({ ...node, isDelete: node.orgCode === "FIN" })),
    },
    holder: {
      ...history.holder,
      user: { ...history.holder.user, isDelete: true },
      position: { ...history.holder.position, isDelete: true },
      organization: {
        ...history.holder.organization,
        isDelete: true,
        fullPath: history.holder.organization.fullPath.map((node) => ({ ...node, isDelete: node.orgCode === "OPS" })),
      },
    },
  };
  const { inputs } = mountAssignments("?lifecycle=ended", {
    "admin.organizationResponsibility.searchAssignments": () => ({ items: [history, deleted], total: 2 }),
    "admin.organizationResponsibility.detailAssignment": () => deleted,
  });
  const row = within(await screen.findByRole("row", { name: /张三（zhangsan）\s*（已删除）/ }));
  const labels = ["张三（zhangsan）", "运营负责人（OPS-LEAD）", "集团 / 运营部", "集团 / 财务部"];
  for (const label of labels) {
    expect(row.getByText(`${label}（已删除）`)).toBeVisible();
    expect(screen.getByText(label)).toBeVisible();
  }
  fireEvent.click(row.getByRole("button", { name: "详情" }));
  const drawer = within(await screen.findByRole("dialog"));
  expect(await drawer.findByText("财务部（FIN）（已删除）")).toBeVisible();
  for (const label of labels) expect(drawer.getByText(`${label}（已删除）`)).toBeVisible();
  expect(drawer.queryByRole("button", { name: /暂停任命|恢复任命|结束任命/ })).not.toBeInTheDocument();
  expect(inputs("detailAssignment")).toEqual([{ id: 102 }]);
});

it("keeps the loaded assignment visible while a failed background refresh can be retried", async () => {
  const failure = rpcFailure(503, undefined, "暂时无法读取任命");
  const refreshing = Promise.withResolvers<typeof failure>();
  const nextDetail = { ...assignment, status: paused, allowedActions: responsibilityAllowedActions(paused) };
  let reads = 0;
  const { inputs, user } = mountAssignments("?assignment=101", {
    "admin.organizationResponsibility.detailAssignment": () => {
      reads += 1;
      if (reads === 1) return assignment;
      return reads === 2 ? refreshing.promise : nextDetail;
    },
    "admin.organizationResponsibility.pauseAssignment": () => ({ changed: true, result: null }),
  });

  const drawer = within(await screen.findByRole("dialog"));
  await user.click(await drawer.findByRole("button", { name: "暂停任命" }));
  await waitFor(() => expect(inputs("detailAssignment")).toHaveLength(2));
  expect(drawer.getByText("张三（zhangsan）")).toBeVisible();
  await act(async () => refreshing.resolve(failure));
  expect(await drawer.findByText("暂时无法读取任命")).toBeVisible();
  expect(drawer.getByText("张三（zhangsan）")).toBeVisible();
  await user.click(drawer.getByRole("button", { name: /重\s*试/ }));
  expect(await drawer.findByRole("button", { name: "恢复任命" })).toBeVisible();
  expect(inputs("pauseAssignment")).toEqual([{ id: 101 }]);
});

it("retries a failed responsibility type catalog read", async () => {
  let retry = false;
  server.use(
    mockAdminRpc({
      "admin.organizationResponsibility.listTypes": () =>
        retry ? responsibilityTypes : rpcFailure(503, undefined, "责任类型目录暂不可用"),
    }).handler,
  );
  const { user } = render(<OrganizationResponsibilityTypeCatalogPage />);
  expect(await screen.findByText("责任类型目录暂不可用")).toBeVisible();
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
  retry = true;
  await user.click(screen.getByRole("button", { name: /重\s*试/ }));
  expect(await screen.findByRole("cell", { name: "head" })).toBeVisible();
});

it("clears responsibility results on employment change and allows retry for the new employment", async () => {
  let available = false;
  const rpc = mockAdminRpc({
    "admin.organizationResponsibility.searchAssignments": ({ employmentId }) => {
      if (employmentId === 42) return { items: [assignment] };
      return available ? { items: [] } : rpcFailure(503);
    },
  });
  server.use(rpc.handler);
  const { rerender, user } = render(<EmploymentResponsibilitySummary employmentId={42} />);
  expect(await screen.findByRole("link", { name: "财务部" })).toHaveAttribute(
    "href",
    expect.stringContaining("employment=42&lifecycle=open&assignment=101"),
  );

  rerender(<EmploymentResponsibilitySummary employmentId={43} />);
  expect(screen.queryByRole("link", { name: "财务部" })).not.toBeInTheDocument();
  expect(await screen.findByText("组织责任加载失败")).toBeVisible();
  available = true;
  await user.click(screen.getByRole("button", { name: /重\s*试/ }));
  expect(await screen.findByText("暂无组织责任")).toBeVisible();
  expect(screen.getByRole("link", { name: "查看全部组织责任" })).toHaveAttribute(
    "href",
    expect.stringContaining("employment=43"),
  );
  expect(rpc.requests.map(({ input }) => input)).toEqual(
    [42, 43, 43].map((employmentId) => ({ employmentId, lifecycle: "open", limit: 20 })),
  );
});
