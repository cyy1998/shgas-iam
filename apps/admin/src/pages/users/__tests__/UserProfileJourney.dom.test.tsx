import { UserStatus, UserType } from "@iam/contracts-core";
import { expect, it } from "vitest";
import { confirmModal, fillField, findModal, selectAntdOption } from "~admin/test/mocks/factories";
import { adminUserDetail } from "~admin/test/mocks/fixtures";
import { mutationCommitted, rpcFailure } from "~admin/test/mocks/rpc";
import { fireEvent, screen, waitFor, within } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";
import { openEdit, renderUsers } from "./user-journey";

registerMswLifecycle();

const { username, name } = adminUserDetail;

it("keeps invalid and rejected drafts, discards explicitly and clears the mobile field", async () => {
  let attempts = 0;
  const { calls } = renderUsers({
    "admin.user.update": () =>
      ++attempts === 1 ? rpcFailure(409, undefined, "基本信息修改被拒绝") : { changed: true, result: null },
  });
  const form = await openEdit();
  const nameInput = () => form.getByRole("textbox", { name: "姓名" });
  const save = () => fireEvent.click(form.getByRole("button", { name: /保\s*存/ }));
  expect(form.queryByRole("textbox", { name: /用户名|微信 ID/ })).not.toBeInTheDocument();
  save();
  expect(await screen.findByText("请先编辑需要保存的字段")).toBeVisible();
  for (const [value, error] of [
    ["   ", "请输入姓名"],
    ["N".repeat(65), "姓名最多64个字符"],
  ]) {
    fillField(nameInput(), value);
    save();
    expect(await form.findByText(error)).toBeVisible();
    expect(nameInput()).toHaveValue(value);
  }
  expect(calls("admin.user.update")).toEqual([]);
  fillField(nameInput(), "保留草稿");
  save();
  expect(await screen.findByText("基本信息修改被拒绝")).toBeVisible();
  expect(nameInput()).toHaveValue("保留草稿");
  expect(calls("admin.user.detail")).toHaveLength(1);
  expect(calls("admin.user.update")).toEqual([{ username, data: { name: "保留草稿" } }]);

  fireEvent.click(form.getByRole("button", { name: /取\s*消/ }));
  await confirmModal("放弃未保存的修改？", "放弃修改");
  fireEvent.click(await screen.findByRole("button", { name: /^编\s*辑$/ }));
  expect(nameInput()).toHaveValue(name);
  fillField(form.getByRole("textbox", { name: "手机号" }), "");
  save();
  expect(await screen.findByText("更新成功")).toBeVisible();
  expect(calls("admin.user.update").at(-1)).toEqual({ username, data: { mobile: null } });
});

it.each([false, true])("finishes an acknowledged save when detail refresh fails, committed=%s", async (committed) => {
  let updated = false;
  const { calls } = renderUsers({
    "admin.user.detail": () => (updated ? rpcFailure(500, undefined, "详情暂时不可用") : adminUserDetail),
    "admin.user.update": () => {
      updated = true;
      return committed ? mutationCommitted : { changed: true, result: null };
    },
  });
  const form = await openEdit();
  fillField(form.getByRole("textbox", { name: "姓名" }), "更新");
  fireEvent.click(form.getByRole("button", { name: /保\s*存/ }));
  expect(await screen.findByText(/基本信息已保存，但详情刷新失败/)).toBeVisible();
  expect(form.queryByRole("textbox", { name: "姓名" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /编\s*辑/ })).toBeEnabled();
  await waitFor(() => expect(calls("admin.user.search")).toHaveLength(2));
  const drawer = within(screen.getByRole("dialog"));
  if (committed) expect(drawer.getByRole("alert")).toHaveTextContent("操作已生效，但后续处理失败");
  expect(calls("admin.user.update")).toEqual([{ username, data: { name: "更新" } }]);
  expect(calls("admin.user.detail")).toHaveLength(2);
});

it("validates user identity, retains a conflict and preserves the explicit password when resubmitted", async () => {
  let attempts = 0;
  const { calls } = renderUsers({
    "admin.user.create": (input) =>
      ++attempts === 1
        ? rpcFailure(409, undefined, "用户名已存在")
        : {
            changed: true,
            result: { username: input.username, user: { username: input.username }, generatedPassword: null },
          },
  });
  fireEvent.click(await screen.findByRole("button", { name: "新建用户" }));
  const form = await findModal("新建用户");
  const userInput = form.getByRole("textbox", { name: "用户名" });
  const nameInput = form.getByRole("textbox", { name: "姓名" });
  const save = () => fireEvent.click(form.getByRole("button", { name: /确\s*定/ }));
  for (const [username, name, usernameError, nameError] of [
    ["   ", "   ", "请输入用户名", "请输入姓名"],
    ["U".repeat(65), "N".repeat(65), "用户名最多64个字符", "姓名最多64个字符"],
  ]) {
    fillField(userInput, username);
    fillField(nameInput, name);
    save();
    expect(await form.findByText(usernameError)).toBeVisible();
    expect(await form.findByText(nameError)).toBeVisible();
    expect(calls("admin.user.create")).toEqual([]);
  }
  fillField(userInput, "  Mixed-Case  ");
  fillField(nameInput, "  新用户  ");
  fillField(form.getByLabelText("初始密码"), "  Secret123  ");
  await selectAntdOption(form.getAllByRole("combobox")[0], UserType.Formal);
  save();
  expect(await screen.findByText("用户名已存在")).toBeVisible();
  expect(screen.queryByText("创建成功")).not.toBeInTheDocument();
  expect(calls("admin.user.create")).toHaveLength(1);
  save();
  expect(await screen.findByText("创建成功")).toBeVisible();
  expect(screen.queryByText("用户创建成功 — 初始密码")).not.toBeInTheDocument();
  const input = {
    username: "Mixed-Case",
    name: "新用户",
    mobile: null,
    wxId: null,
    userType: UserType.Formal,
    status: UserStatus.Enable,
    password: "  Secret123  ",
  };
  expect(calls("admin.user.create")).toEqual([input, input]);
  await waitFor(() => expect(calls("admin.user.detail")).toEqual([{ username: "Mixed-Case" }]));
});
