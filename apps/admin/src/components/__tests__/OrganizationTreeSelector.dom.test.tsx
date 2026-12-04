import OrganizationTreeSelector from "@admin/components/OrganizationTreeSelector";
import type { OrganizationSelectorNode } from "@admin/services/organization";
import { OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { message } from "antd";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "~admin/test/render";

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

describe("OrganizationTreeSelector request filters", () => {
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
