import OrganizationTreeSelector from "@admin/features/organization-selector/OrganizationTreeSelector";
import type { OrganizationSelectorNode } from "@admin/services/organization";
import { OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { message } from "antd";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "~admin/test/render";

const organizationService = vi.hoisted(() => ({ getNodes: vi.fn() }));

vi.mock("@admin/services/organization", () => ({
  getOrganizationSelectorNodes: organizationService.getNodes,
}));

function node(orgCode: string): OrganizationSelectorNode {
  return {
    id: 1,
    orgCode,
    orgName: orgCode,
    orgType: OrganizationType.Department,
    status: OrganizationStatus.Enable,
    level: OrganizationLevel.Two,
    parentId: 0,
    isLeaf: true,
    fullPath: [],
    pathText: orgCode,
    selectable: true,
  };
}

beforeEach(() => {
  organizationService.getNodes.mockReset().mockResolvedValue([]);
  vi.spyOn(message, "error");
});

afterEach(() => vi.restoreAllMocks());

function branchToggle(title: string) {
  const toggle = screen
    .getByText(title)
    .closest(".ant-select-tree-treenode")
    ?.querySelector(".ant-select-tree-switcher");
  if (!toggle) throw new Error("Expected a branch expansion control");
  return toggle;
}

describe("OrganizationTreeSelector request filters", () => {
  it("clears the search and discards a pending response when the dropdown closes", async () => {
    const pending = Promise.withResolvers<OrganizationSelectorNode[]>();
    organizationService.getNodes.mockImplementation(({ text }: { text?: string }) =>
      text ? pending.promise : Promise.resolve([node("ROOT")]),
    );
    const { user } = render(
      <>
        <OrganizationTreeSelector />
        <button type="button">关闭树选择</button>
      </>,
    );
    const input = screen.getByRole("combobox");
    await user.click(input);
    await screen.findByText("ROOT (ROOT)");
    await user.type(input, "x");
    expect(input.closest(".ant-select")).toHaveClass("ant-select-loading");
    await user.click(screen.getByRole("button", { name: "关闭树选择" }));
    await waitFor(() => expect(input).toHaveValue(""));
    expect(input.closest(".ant-select")).not.toHaveClass("ant-select-loading");
    await act(async () => pending.resolve([node("LATE")]));
    await user.click(input);
    expect(await screen.findByText("ROOT (ROOT)")).toBeVisible();
    expect(screen.queryByText("LATE (LATE)")).not.toBeInTheDocument();
  });

  it("selects a search result as a leaf and reopens on the organization tree", async () => {
    organizationService.getNodes.mockImplementation(({ text }: { text?: string }) =>
      Promise.resolve(text ? [{ ...node("FOUND"), isLeaf: false }] : [node("ROOT")]),
    );
    const onChange = vi.fn();
    const { user } = render(<OrganizationTreeSelector onChange={onChange} />);
    const input = screen.getByRole("combobox");
    await user.click(input);
    await screen.findByText("ROOT (ROOT)");
    await user.type(input, "x");
    const result = await screen.findByText("FOUND (FOUND)");
    expect(branchToggle("FOUND (FOUND)")).toHaveClass("ant-select-tree-switcher-noop");
    await user.click(result);
    expect(onChange).toHaveBeenCalledWith("FOUND");
    await user.click(input);
    expect(await screen.findByText("ROOT (ROOT)")).toBeVisible();
    expect(input).toHaveValue("");
  });

  it("allows expanding a branch again after loading its children fails", async () => {
    const failed = Promise.withResolvers<OrganizationSelectorNode[]>();
    let childRequests = 0;
    organizationService.getNodes.mockImplementation(({ parentOrgCode }: { parentOrgCode?: string | null }) => {
      if (parentOrgCode !== "ROOT") return Promise.resolve([{ ...node("ROOT"), isLeaf: false }]);
      childRequests += 1;
      return childRequests === 1 ? failed.promise : Promise.resolve([node("CHILD")]);
    });
    render(<OrganizationTreeSelector />);
    fireEvent.mouseDown(screen.getByRole("combobox"));
    await screen.findByText("ROOT (ROOT)");
    fireEvent.click(branchToggle("ROOT (ROOT)"));
    await waitFor(() => expect(childRequests).toBe(1));
    await act(async () => failed.reject(new Error("下级组织暂不可用")));
    expect(message.error).toHaveBeenCalledWith("下级组织暂不可用");
    expect(branchToggle("ROOT (ROOT)").closest("[role=treeitem]")).not.toHaveClass("ant-select-tree-treenode-loading");
    fireEvent.click(branchToggle("ROOT (ROOT)"));
    fireEvent.click(branchToggle("ROOT (ROOT)"));
    expect(await screen.findByText("CHILD (CHILD)")).toBeVisible();
    expect(childRequests).toBe(2);
  });

  it("removes the selected fallback when its real parent loads or the selection changes", async () => {
    const children = Promise.withResolvers<OrganizationSelectorNode[]>();
    organizationService.getNodes.mockImplementation(
      ({ orgCode, parentOrgCode }: { orgCode?: string; parentOrgCode?: string | null }) =>
        parentOrgCode === "ROOT"
          ? children.promise
          : Promise.resolve(orgCode ? [node(orgCode)] : [{ ...node("ROOT"), isLeaf: false }]),
    );
    const { rerender } = render(<OrganizationTreeSelector value="CHILD" />);
    fireEvent.mouseDown(screen.getByRole("combobox"));
    await screen.findByText("ROOT (ROOT)");
    const tree = within(screen.getByRole("tree"));
    expect(await tree.findByText("CHILD (CHILD)")).toBeVisible();
    fireEvent.click(branchToggle("ROOT (ROOT)"));
    await act(async () => children.resolve([node("CHILD")]));
    expect(tree.getAllByText("CHILD (CHILD)")).toHaveLength(1);
    fireEvent.click(branchToggle("ROOT (ROOT)"));
    await waitFor(() => expect(tree.queryByText("CHILD (CHILD)")).not.toBeInTheDocument());

    rerender(<OrganizationTreeSelector value="MISSING" />);
    expect(await tree.findByText("MISSING (MISSING)")).toBeVisible();
    rerender(<OrganizationTreeSelector value="CHILD" />);
    expect(tree.queryByText("MISSING (MISSING)")).not.toBeInTheDocument();
  });

  it("keeps the latest search result when older responses finish later and ignores searches cleared by the user", async () => {
    const first = Promise.withResolvers<OrganizationSelectorNode[]>();
    const second = Promise.withResolvers<OrganizationSelectorNode[]>();
    const cleared = Promise.withResolvers<OrganizationSelectorNode[]>();
    organizationService.getNodes.mockImplementation(({ text }: { text?: string }) =>
      text === "old"
        ? first.promise
        : text === "new"
          ? second.promise
          : text === "cleared"
            ? cleared.promise
            : Promise.resolve([node("ROOT")]),
    );
    render(<OrganizationTreeSelector />);
    const input = screen.getByRole("combobox");
    fireEvent.mouseDown(input);
    await screen.findByText("ROOT (ROOT)");
    fireEvent.change(input, { target: { value: "old" } });
    fireEvent.change(input, { target: { value: "new" } });
    await act(async () => second.resolve([node("NEW")]));
    expect(screen.getByText("NEW (NEW)")).toBeVisible();
    await act(async () => first.resolve([node("OLD")]));
    expect(screen.queryByText("OLD (OLD)")).not.toBeInTheDocument();
    expect(screen.getByText("NEW (NEW)")).toBeVisible();
    fireEvent.change(input, { target: { value: "cleared" } });
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => cleared.resolve([node("CLEARED")]));
    expect(screen.getByText("ROOT (ROOT)")).toBeVisible();
    expect(screen.queryByText("CLEARED (CLEARED)")).not.toBeInTheDocument();
  });

  it("ignores stale errors without clearing the current loading state and invalidates searches on unmount", async () => {
    const stale = Promise.withResolvers<OrganizationSelectorNode[]>();
    const current = Promise.withResolvers<OrganizationSelectorNode[]>();
    const abandoned = Promise.withResolvers<OrganizationSelectorNode[]>();
    organizationService.getNodes.mockImplementation(({ text }: { text?: string }) =>
      text === "old"
        ? stale.promise
        : text === "new"
          ? current.promise
          : text === "abandoned"
            ? abandoned.promise
            : Promise.resolve([node("ROOT")]),
    );
    const { unmount } = render(<OrganizationTreeSelector />);
    const input = screen.getByRole("combobox");
    fireEvent.mouseDown(input);
    await screen.findByText("ROOT (ROOT)");
    fireEvent.change(input, { target: { value: "old" } });
    fireEvent.change(input, { target: { value: "new" } });
    await act(async () => stale.reject(new Error("过期错误")));
    expect(message.error).not.toHaveBeenCalled();
    expect(input.closest(".ant-select")).toHaveClass("ant-select-loading");
    expect(screen.queryByText("ROOT (ROOT)")).not.toBeInTheDocument();
    await act(async () => current.resolve([node("NEW")]));
    expect(input.closest(".ant-select")).not.toHaveClass("ant-select-loading");
    expect(screen.getByText("NEW (NEW)")).toBeVisible();
    fireEvent.change(input, { target: { value: "abandoned" } });
    unmount();
    await act(async () => abandoned.reject(new Error("卸载后错误")));
    expect(message.error).not.toHaveBeenCalled();
  });

  it("invalidates search results on scope changes and handles only the current search error", async () => {
    const old = Promise.withResolvers<OrganizationSelectorNode[]>();
    const failed = Promise.withResolvers<OrganizationSelectorNode[]>();
    organizationService.getNodes.mockImplementation(
      ({ text, visibleStatuses }: { text?: string; visibleStatuses: OrganizationStatus[] }) =>
        text === "old"
          ? old.promise
          : text === "failed"
            ? failed.promise
            : Promise.resolve([node(visibleStatuses.includes(OrganizationStatus.Disable) ? "ARCHIVE" : "ROOT")]),
    );
    const { rerender } = render(<OrganizationTreeSelector />);
    const input = screen.getByRole("combobox");
    fireEvent.mouseDown(input);
    await screen.findByText("ROOT (ROOT)");
    fireEvent.change(input, { target: { value: "old" } });
    rerender(<OrganizationTreeSelector visibleStatuses={[OrganizationStatus.Disable]} />);
    fireEvent.mouseDown(screen.getByRole("combobox"));
    await screen.findByText("ARCHIVE (ARCHIVE)");
    await act(async () => old.resolve([node("OLD")]));
    expect(screen.queryByText("OLD (OLD)")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "failed" } });
    await act(async () => failed.reject(new Error("组织搜索失败")));
    expect(message.error).toHaveBeenCalledWith("组织搜索失败");
  });
  it.each([
    { name: "default statuses", visibleStatuses: undefined, expectedStatuses: [OrganizationStatus.Enable] },
    {
      name: "explicit statuses",
      visibleStatuses: [OrganizationStatus.Enable, OrganizationStatus.Pause],
      expectedStatuses: [OrganizationStatus.Enable, OrganizationStatus.Pause],
    },
    { name: "empty statuses", visibleStatuses: [], expectedStatuses: [] },
  ])(
    "forwards $name for roots, selected organization, children and search",
    async ({ visibleStatuses, expectedStatuses }) => {
      organizationService.getNodes.mockImplementation(({ parentOrgCode }: { parentOrgCode?: string | null }) =>
        Promise.resolve(parentOrgCode === null ? [{ ...node("ROOT"), isLeaf: false }] : [node("CHILD")]),
      );
      render(
        <OrganizationTreeSelector
          value="SELECTED"
          visibleStatuses={visibleStatuses}
          selectableOrgTypes={[OrganizationType.Department]}
          selectableStatuses={[OrganizationStatus.Enable]}
        />,
      );

      const filters = {
        visibleStatuses: expectedStatuses,
        selectableOrgTypes: [OrganizationType.Department],
        selectableStatuses: [OrganizationStatus.Enable],
      };
      await waitFor(() => {
        expect(organizationService.getNodes).toHaveBeenCalledWith({ ...filters, parentOrgCode: null, pageSize: 100 });
        expect(organizationService.getNodes).toHaveBeenCalledWith({ ...filters, orgCode: "SELECTED", pageSize: 1 });
      });

      const input = screen.getByRole("combobox");
      fireEvent.mouseDown(input);
      const root = await screen.findByText("ROOT (ROOT)");
      const toggle = root.closest(".ant-select-tree-treenode")?.querySelector(".ant-select-tree-switcher");
      if (!toggle) throw new Error("Expected a branch expansion control");
      fireEvent.click(toggle);
      await waitFor(() => {
        expect(organizationService.getNodes).toHaveBeenCalledWith({ ...filters, parentOrgCode: "ROOT", pageSize: 200 });
      });

      fireEvent.change(screen.getByRole("combobox"), { target: { value: "  部门  " } });
      await waitFor(() => {
        expect(organizationService.getNodes).toHaveBeenCalledWith({ ...filters, text: "部门", pageSize: 80 });
      });
    },
  );
});
