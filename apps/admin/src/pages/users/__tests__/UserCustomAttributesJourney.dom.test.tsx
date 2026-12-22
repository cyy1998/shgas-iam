import UsersPage from "@admin/pages/users";
import {
  type CustomAttributeDefinition,
  type CustomAttributeValues,
  CustomAttributeValuesSchema,
} from "@iam/contracts-core/custom-attributes";
import { expect, it } from "vitest";
import { fillField, findModal, selectAntdOption } from "~admin/test/mocks/factories";
import { adminUserDetail } from "~admin/test/mocks/fixtures";
import { mockAdminRpc } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { fireEvent, render, screen, within } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";
import { locationAttribute, renderUsers } from "./user-journey";

registerMswLifecycle();

it("creates, edits, and disables a user attribute definition", async () => {
  let definitions: CustomAttributeDefinition[] = [];
  const { user, collectMutationRequests } = renderUsers({
    "admin.customAttribute.list": () => definitions,
    "admin.customAttribute.create": () => {
      definitions = [{ ...locationAttribute, options: [] }];
      return { changed: true, result: definitions[0] };
    },
    "admin.customAttribute.update": () => {
      definitions = [{ ...definitions[0], displayName: "办公区域" }];
      return { changed: true, result: null };
    },
    "admin.customAttribute.setEnabled": () => {
      definitions = [{ ...definitions[0], enabled: false }];
      return { changed: true, result: null };
    },
  });
  await user.click(screen.getByRole("button", { name: "自定义属性" }));
  const drawer = await findModal("自定义属性定义");
  await drawer.findByText("暂无自定义属性定义");
  await user.click(drawer.getByRole("button", { name: "新建属性定义" }));
  fillField(drawer.getByRole("textbox", { name: /属性编码/ }), "office_location");
  fillField(drawer.getByRole("textbox", { name: /显示名称/ }), "办公地点");
  await user.click(drawer.getByRole("button", { name: "保存定义" }));
  expect(await drawer.findByText("办公地点")).toBeInTheDocument();
  await user.click(drawer.getByRole("button", { name: "编辑定义" }));
  expect(drawer.getByRole("textbox", { name: /属性编码/ })).toBeDisabled();
  expect(drawer.getByRole("textbox", { name: /属性编码/ })).toHaveAccessibleDescription("属性编码创建后不可修改。");
  const label = drawer.getByRole("textbox", { name: /显示名称/ });
  fillField(label, "办公区域");
  await user.click(drawer.getByRole("button", { name: "保存定义" }));
  expect(await drawer.findByText("办公区域")).toBeInTheDocument();
  await user.click(drawer.getByRole("button", { name: "停用" }));
  expect(await drawer.findByText("已停用")).toBeInTheDocument();
  expect(collectMutationRequests().map(({ input }) => input)).toMatchObject([
    { entityType: "user", code: "office_location", valueType: "text", displayName: "办公地点" },
    { entityType: "user", code: "office_location", patch: { displayName: "办公区域" } },
    { entityType: "user", code: "office_location", enabled: false },
  ]);
});

it("edits complex custom attributes and shows the persisted values on reread", async () => {
  const baseDefinition = { entityType: "user", enabled: true, orderNum: 0, description: null, options: [] } as const;
  const definitions: CustomAttributeDefinition[] = [
    { ...baseDefinition, code: "available", valueType: "boolean", displayName: "可出差", options: [] },
    { ...baseDefinition, code: "allocation", valueType: "number", displayName: "分配份额", options: [] },
    { ...baseDefinition, code: "start_date", valueType: "date", displayName: "入组日期", options: [] },
    {
      ...baseDefinition,
      code: "department",
      valueType: "single_select",
      displayName: "财务分类",
      options: [
        { code: "legacy", displayName: "旧分类", enabled: false },
        { code: "current", displayName: "当前分类", enabled: true },
      ],
    },
    { ...baseDefinition, code: "skills", valueType: "text_list", displayName: "技能", options: [] },
  ];
  let values: CustomAttributeValues = {
    available: true,
    allocation: 10,
    start_date: "2026-01-01",
    department: "legacy",
    skills: ["保留", "移除"],
  };
  const rpc = mockAdminRpc({
    "admin.user.detail": () => ({
      ...adminUserDetail,
      customAttributes: values,
      customAttributeDefinitions: definitions,
    }),
    "admin.user.update": ({ data }) => {
      values = CustomAttributeValuesSchema.parse(data.customAttributes);
      return { changed: true, result: null };
    },
  });
  server.use(rpc.handler);
  const { user } = render(<UsersPage />);
  const row = within(await screen.findByRole("row", { name: /张三/ }));
  await user.click(row.getByRole("button", { name: "查看" }));
  const profile = within(await screen.findByRole("region", { name: "基本信息" }));
  expect(await profile.findByText("旧分类（已停用）")).toBeVisible();

  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: /编\s*辑/ }));
  await selectAntdOption(profile.getByRole("combobox", { name: "可出差" }), "否");
  const allocation = profile.getByRole("spinbutton", { name: "分配份额" });
  expect(allocation).toHaveValue("10");
  fillField(allocation, "12.5");
  fireEvent.change(profile.getByLabelText("入组日期"), { target: { value: "2026-03-08" } });
  await selectAntdOption(profile.getByRole("combobox", { name: "财务分类" }), "当前分类");
  await user.click(profile.getByRole("button", { name: "删除技能第 2 项" }));
  await user.click(profile.getByRole("button", { name: "添加技能项" }));
  fireEvent.change(profile.getByRole("textbox", { name: "技能 第 2 项" }), { target: { value: "新增" } });
  await user.click(profile.getByRole("button", { name: /保\s*存/ }));

  expect(await profile.findByText("2026-03-08")).toBeVisible();
  expect(profile.getByText("当前分类")).toBeVisible();
  expect(profile.getByText("12.5", { exact: true })).toBeVisible();
  expect(profile.getByText("否", { exact: true })).toBeVisible();
  expect(profile.getByText("新增")).toBeVisible();
  expect(profile.queryByText("移除")).not.toBeInTheDocument();
  expect(rpc.collectMutationRequests().map(({ input }) => input)).toEqual([
    {
      username: adminUserDetail.username,
      data: {
        customAttributes: {
          available: false,
          allocation: 12.5,
          start_date: "2026-03-08",
          department: "current",
          skills: ["保留", "新增"],
        },
      },
    },
  ]);
});
