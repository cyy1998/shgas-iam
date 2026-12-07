import CustomAttributeDefinitionsDrawer from "@admin/components/custom-attributes/CustomAttributeDefinitionsDrawer";
import { useCustomAttributeDefinitions } from "@admin/components/custom-attributes/useCustomAttributeDefinitions";
import type { CustomAttributeDefinition } from "@iam/contracts-core/custom-attributes";
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { fillField, findModal } from "~admin/test/mocks/factories";
import { mockAdminRpc, rpcFailure } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { act, fireEvent, render, screen, waitFor } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();

const definition = {
  entityType: "user",
  code: "office",
  displayName: "办公地点",
  valueType: "single_select",
  description: null,
  orderNum: 0,
  enabled: true,
  options: [{ code: "east", displayName: "东区", enabled: true }],
} satisfies CustomAttributeDefinition;

it("ignores whitespace-only edits and submits normalized definition and option names", async () => {
  const { handler, collectMutationRequests } = mockAdminRpc({
    "admin.customAttribute.list": () => [definition],
    "admin.customAttribute.update": () => ({ changed: true, result: null }),
  });
  server.use(handler);
  const { user } = render(<CustomAttributeDefinitionsDrawer open entityType="user" onClose={() => {}} />);
  const drawer = await findModal("自定义属性定义");
  await user.click(await drawer.findByRole("button", { name: "编辑定义" }));
  fillField(drawer.getByRole("textbox", { name: /显示名称/ }), " 办公地点 ");
  fillField(drawer.getByRole("textbox", { name: /选项名称/ }), " 东区 ");
  await user.click(drawer.getByRole("button", { name: "保存定义" }));
  await drawer.findByRole("button", { name: "编辑定义" });
  expect(collectMutationRequests()).toEqual([]);

  await user.click(drawer.getByRole("button", { name: "编辑定义" }));
  fillField(drawer.getByRole("textbox", { name: /显示名称/ }), " 办公区域 ");
  fillField(drawer.getByRole("textbox", { name: /选项名称/ }), " 东楼 ");
  await user.click(drawer.getByRole("button", { name: "保存定义" }));
  await drawer.findByRole("button", { name: "编辑定义" });
  expect(collectMutationRequests().map(({ input }) => input)).toEqual([
    {
      entityType: "user",
      code: "office",
      patch: { displayName: "办公区域", options: [{ code: "east", displayName: "东楼", enabled: true }] },
    },
  ]);
});

it("reports duplicate filled option codes separately from blank option codes", async () => {
  const { handler, collectMutationRequests } = mockAdminRpc({ "admin.customAttribute.list": () => [definition] });
  server.use(handler);
  const { user } = render(<CustomAttributeDefinitionsDrawer open entityType="user" onClose={() => {}} />);
  const drawer = await findModal("自定义属性定义");
  await user.click(await drawer.findByRole("button", { name: "编辑定义" }));
  await user.click(drawer.getByRole("button", { name: "添加选项" }));
  await user.click(drawer.getByRole("button", { name: "添加选项" }));
  const [, code] = drawer.getAllByRole("textbox", { name: /选项编码/ });
  await user.click(drawer.getByRole("button", { name: "保存定义" }));
  await waitFor(() => expect(code).toHaveAttribute("aria-invalid", "true"));
  expect(drawer.queryByText("单选选项编码重复")).not.toBeInTheDocument();
  expect(collectMutationRequests()).toEqual([]);

  fillField(code, "east");
  await user.click(drawer.getByRole("button", { name: "保存定义" }));
  expect(await drawer.findByText("单选选项编码重复")).toBeVisible();
  expect(collectMutationRequests()).toEqual([]);
});

it("keeps editing through a mask click and discards the draft on close or category change", async () => {
  const { handler } = mockAdminRpc({
    "admin.customAttribute.list": ({ entityType }) => [{ ...definition, entityType }],
  });
  server.use(handler);
  const onClose = vi.fn();
  const { rerender, user } = render(<CustomAttributeDefinitionsDrawer open entityType="user" onClose={onClose} />);
  const drawer = await findModal("自定义属性定义");
  await user.click(await drawer.findByRole("button", { name: "编辑定义" }));
  const name = drawer.getByRole("textbox", { name: /显示名称/ });
  fillField(name, "未保存");
  const mask = document.querySelector(".ant-drawer-mask");
  if (!mask) throw new Error("Expected a drawer mask");
  fireEvent.click(mask);
  expect(name).toHaveValue("未保存");
  expect(onClose).not.toHaveBeenCalled();

  rerender(<CustomAttributeDefinitionsDrawer open={false} entityType="user" onClose={onClose} />);
  rerender(<CustomAttributeDefinitionsDrawer open entityType="user" onClose={onClose} />);
  await user.click(await drawer.findByRole("button", { name: "编辑定义" }));
  expect(drawer.getByRole("textbox", { name: /显示名称/ })).toHaveValue(definition.displayName);
  fillField(drawer.getByRole("textbox", { name: /显示名称/ }), "另一个草稿");
  rerender(<CustomAttributeDefinitionsDrawer open entityType="organization" onClose={onClose} />);
  await drawer.findByRole("button", { name: "编辑定义" });
  expect(drawer.queryByRole("button", { name: "保存定义" })).not.toBeInTheDocument();
});

it("submits a toggle once and ignores its failure after changing category", async () => {
  const operation = Promise.withResolvers<ReturnType<typeof rpcFailure>>();
  const { handler, collectMutationRequests } = mockAdminRpc({
    "admin.customAttribute.list": ({ entityType }) => [{ ...definition, entityType }],
    "admin.customAttribute.setEnabled": () => operation.promise,
  });
  server.use(handler);
  const onClose = vi.fn();
  const { rerender } = render(<CustomAttributeDefinitionsDrawer open entityType="user" onClose={onClose} />);
  const drawer = await findModal("自定义属性定义");
  const toggle = await drawer.findByRole("button", { name: /停\s*用/ });
  try {
    act(() => {
      toggle.click();
      toggle.click();
    });
    await waitFor(() => expect(collectMutationRequests()).toHaveLength(1));
    rerender(<CustomAttributeDefinitionsDrawer open entityType="organization" onClose={onClose} />);
  } finally {
    operation.resolve(rpcFailure(503, undefined, "用户属性保存失败"));
  }
  await waitFor(() => expect(drawer.getByRole("button", { name: /停\s*用/ })).toBeEnabled());
  expect(collectMutationRequests().map(({ input }) => input)).toEqual([
    { entityType: "user", code: "office", enabled: false },
  ]);
  expect(screen.queryByText("用户属性保存失败")).not.toBeInTheDocument();
});

it("shows the list error details and recovers on retry", async () => {
  let reads = 0;
  const { handler } = mockAdminRpc({
    "admin.customAttribute.list": () => (++reads === 1 ? rpcFailure(503, undefined, "定义服务暂不可用") : [definition]),
  });
  server.use(handler);
  const { user } = render(<CustomAttributeDefinitionsDrawer open entityType="user" onClose={() => {}} />);
  const drawer = await findModal("自定义属性定义");
  expect(await drawer.findByText("定义服务暂不可用")).toBeVisible();
  await user.click(drawer.getByRole("button", { name: /重\s*试/ }));
  expect(await drawer.findByText(definition.displayName)).toBeVisible();
  expect(drawer.queryByText("定义服务暂不可用")).not.toBeInTheDocument();
});

it("does not retain the previous definition list when disabled", async () => {
  server.use(mockAdminRpc({ "admin.customAttribute.list": () => [definition] }).handler);
  const { result, rerender } = renderHook(({ open }) => useCustomAttributeDefinitions("user", open), {
    initialProps: { open: true },
  });
  await waitFor(() => expect(result.current.state).toEqual({ status: "ready", definitions: [definition] }));
  rerender({ open: false });
  expect(result.current.state).toEqual({ status: "loading" });
});
