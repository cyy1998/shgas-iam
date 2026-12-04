import PositionsPage from "@admin/pages/positions";
import { PositionStatus } from "@iam/contracts-core";
import { expect, it } from "vitest";
import { confirmModal, fillField, findModal, selectAntdOption } from "~admin/test/mocks/factories";
import { adminPositions } from "~admin/test/mocks/fixtures";
import { mockAdminRpc, type RpcResolvers, rpcFailure } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { fireEvent, render, screen, waitFor, within } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();

const position = adminPositions[0];
const done = { changed: true, result: null };
const careerLevel = {
  entityType: "position",
  code: "career_level",
  displayName: "岗位职级",
  valueType: "text",
  description: null,
  orderNum: 0,
  enabled: true,
  options: [],
} as const;

function mountPositions(overrides: RpcResolvers) {
  const rpc = mockAdminRpc(overrides);
  server.use(rpc.handler);
  return {
    ...render(<PositionsPage />),
    inputs: (action: string) => rpc.requests.filter(({ procedure }) => procedure === action).map(({ input }) => input),
  };
}

async function edit() {
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  return within(await screen.findByRole("dialog"));
}

it("defines a position attribute, validates name and code boundaries, then creates and clears the attribute", async () => {
  let defined = false;
  let career: string | null = "P5";
  const { inputs } = mountPositions({
    "admin.customAttribute.list": () => (defined ? [careerLevel] : []),
    "admin.customAttribute.create": () => {
      defined = true;
      return { changed: true, result: careerLevel };
    },
    "admin.position.create": () => ({ changed: true, result: position }),
    "admin.position.detail": () => ({
      ...position,
      customAttributeDefinitions: [careerLevel],
      customAttributes: { career_level: career },
    }),
    "admin.position.update": () => {
      career = null;
      return done;
    },
  });
  fireEvent.click(await screen.findByRole("button", { name: "自定义属性" }));
  const drawer = await findModal("自定义属性定义");
  fireEvent.click(await drawer.findByRole("button", { name: "新建属性定义" }));
  fillField(drawer.getByRole("textbox", { name: /属性编码/ }), careerLevel.code);
  fillField(drawer.getByRole("textbox", { name: /显示名称/ }), careerLevel.displayName);
  fireEvent.click(drawer.getByRole("button", { name: "保存定义" }));
  await drawer.findByText(careerLevel.displayName);
  expect(inputs("admin.customAttribute.create")).toMatchObject([{ entityType: "position", code: careerLevel.code }]);
  fireEvent.click(drawer.getByRole("button", { name: "关闭" }));
  fireEvent.click(screen.getByRole("button", { name: "新建岗位" }));

  const form = within(await screen.findByRole("dialog"));
  const submit = form.getByRole("button", { name: /确\s*定/ });
  const code = form.getByRole("textbox", { name: "岗位编码" });
  const name = form.getByRole("textbox", { name: "岗位名称" });
  for (const [posCode, posName, codeError, nameError] of [
    ["   ", "   ", "请输入岗位编码", "请输入岗位名称"],
    ["C".repeat(65), "N".repeat(129), "岗位编码最多64个字符", "岗位名称最多128个字符"],
  ]) {
    fillField(code, posCode);
    fillField(name, posName);
    fireEvent.click(submit);
    expect(await form.findByText(codeError)).toBeVisible();
    expect(await form.findByText(nameError)).toBeVisible();
    expect(inputs("admin.position.create")).toEqual([]);
  }
  fillField(code, `  ${"C".repeat(64)}  `);
  fillField(name, `  ${"N".repeat(128)}  `);
  fillField(await form.findByRole("textbox", { name: careerLevel.displayName }), "P5");
  fireEvent.click(submit);
  expect(await screen.findByText("创建成功")).toBeVisible();
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(inputs("admin.position.create")).toEqual([
    {
      posCode: "C".repeat(64),
      posName: "N".repeat(128),
      status: PositionStatus.Enable,
      customAttributes: { career_level: "P5" },
    },
  ]);
  await waitFor(() => expect(inputs("admin.position.search").length).toBeGreaterThan(1));
  fireEvent.click(screen.getByRole("button", { name: "详情" }));
  const detail = await findModal("岗位详情");
  expect(await detail.findByText("P5")).toBeVisible();
  fireEvent.click(detail.getByRole("button", { name: "关闭" }));
  const update = await edit();
  const attribute = await update.findByRole("textbox", { name: careerLevel.displayName });
  expect(attribute).toHaveValue("P5");
  fillField(attribute, "");
  fireEvent.click(update.getByRole("button", { name: /确\s*定/ }));
  expect(await screen.findByText("更新成功")).toBeVisible();
  expect(inputs("admin.position.update")).toMatchObject([{ data: { customAttributes: { career_level: null } } }]);
});

it("keeps a rejected edit open and applies changes or no-ops only when submitted", async () => {
  let attempts = 0;
  const { inputs } = mountPositions({
    "admin.position.update": () =>
      [rpcFailure(404, undefined, "岗位不存在"), done, { ...done, changed: false }][attempts++],
  });
  let form = await edit();
  const name = form.getByRole("textbox", { name: "岗位名称" });
  fillField(name, " 修改后的岗位 ");
  const save = () => fireEvent.click(form.getByRole("button", { name: /确\s*定/ }));
  save();
  expect(await screen.findByText("岗位不存在")).toBeVisible();
  expect(name).toHaveValue(" 修改后的岗位 ");
  expect(screen.queryByText("更新成功")).not.toBeInTheDocument();
  expect(inputs("admin.position.update")).toHaveLength(1);
  const searchesBefore = inputs("admin.position.search").length;
  save();
  expect(await screen.findByText("更新成功")).toBeVisible();
  await waitFor(() => expect(inputs("admin.position.search").length).toBeGreaterThan(searchesBefore));
  const expected = { posCode: position.posCode, data: { posName: "修改后的岗位", description: position.description } };
  expect(inputs("admin.position.update")).toEqual([expected, expected]);

  form = await edit();
  await selectAntdOption(form.getByRole("combobox", { name: "状态" }), "暂停");
  save();
  expect(await screen.findByText("无需修改")).toBeVisible();
  expect(inputs("admin.position.update").at(-1)).toMatchObject({ data: { status: PositionStatus.Pause } });
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

it.each([true, false])("reports the result of status changes (changed=%s) and confirms deletion", async (changed) => {
  const { inputs, user } = mountPositions({
    "admin.position.updateStatus": () => ({ ...done, changed }),
    "admin.position.delete": () => done,
  });
  await user.hover(await screen.findByRole("button", { name: "状态" }));
  await user.click(await screen.findByText("切为「暂停」"));
  expect(await screen.findByText(changed ? "状态已更新" : "无需修改")).toBeVisible();
  expect(inputs("admin.position.updateStatus")).toEqual([{ posCode: position.posCode, status: PositionStatus.Pause }]);
  if (!changed) return;
  fireEvent.click(screen.getByRole("button", { name: "删除" }));
  expect(inputs("admin.position.delete")).toEqual([]);
  await confirmModal(`删除岗位 ${position.posName}？`);
  expect(await screen.findByText("已删除")).toBeVisible();
  expect(inputs("admin.position.delete")).toEqual([{ posCode: position.posCode }]);
});
