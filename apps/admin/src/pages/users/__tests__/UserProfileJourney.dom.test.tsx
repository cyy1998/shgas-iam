import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { fillField, findModal } from "~admin/test/mocks/factories";
import { adminUserDetail } from "~admin/test/mocks/fixtures";
import { server } from "~admin/test/mocks/server";
import { screen, waitFor, within } from "~admin/test/render";
import { registerAdminAppLifecycle } from "~admin/test/render-app";
import { registerMswLifecycle } from "~admin/test/setup-msw";
import { mutation, mutationFailure, openEdit, registerUserMutations, renderForm, renderPage } from "./user-journey";

registerMswLifecycle();
registerAdminAppLifecycle();

describe("User profile and form validation", () => {
  registerUserMutations();
  it("discards cancelled edits and starts the next edit from the current detail", async () => {
    const requests = mutation("update", { changed: true, result: null });
    const { user, details } = renderPage();
    const form = await openEdit(user);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(form.queryByRole("textbox", { name: "用户名" })).not.toBeInTheDocument();
    fillField(form.getByRole("textbox", { name: "姓名" }), "未保存姓名");
    await user.click(form.getByRole("button", { name: /取\s*消/ }));
    await user.click(await screen.findByRole("button", { name: "放弃修改" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "放弃修改" })).not.toBeInTheDocument());
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: /编\s*辑/ }));
    expect(form.getByRole("textbox", { name: "姓名" })).toHaveValue(adminUserDetail.name);
    await user.click(form.getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText("请先编辑需要保存的字段")).toBeInTheDocument();
    expect(requests).toEqual([]);
    expect(details).toHaveBeenCalledTimes(1);
  });

  it("clears optional profile fields without sending the untouched profile", async () => {
    const requests = mutation("update", { changed: true, result: null });
    const { user } = renderPage();
    const form = await openEdit(user);
    await user.clear(form.getByRole("textbox", { name: "手机号" }));
    expect(form.queryByRole("textbox", { name: /微信 ID/ })).not.toBeInTheDocument();
    await user.click(form.getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText("更新成功")).toBeInTheDocument();
    expect(requests).toEqual([{ "0": { username: adminUserDetail.username, data: { mobile: null } } }]);
  });

  it.each([
    ["   ", "请输入姓名"],
    ["N".repeat(65), "姓名最多64个字符"],
  ])("keeps an invalid edited name out of the update request", async (nameInput, error) => {
    const requests = mutation("update", { changed: true, result: null });
    const { user } = renderPage();
    const form = await openEdit(user);
    await user.clear(form.getByRole("textbox", { name: "姓名" }));
    await user.click(form.getByRole("textbox", { name: "姓名" }));
    await user.paste(nameInput);
    await user.click(form.getByRole("button", { name: /保\s*存/ }));
    expect(await form.findByText(error)).toBeInTheDocument();
    expect(form.getByRole("textbox", { name: "姓名" })).toHaveValue(nameInput);
    expect(requests).toEqual([]);
  });

  it("retains the inline draft on a rejected save without replaying the update", async () => {
    const requests = mutationFailure("update", "基本信息修改被拒绝");
    const { user, details } = renderPage();
    const form = await openEdit(user);
    fillField(form.getByRole("textbox", { name: "姓名" }), "保留草稿");
    await user.click(form.getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText("基本信息修改被拒绝")).toBeInTheDocument();
    expect(form.getByRole("textbox", { name: "姓名" })).toHaveValue("保留草稿");
    expect(form.getByRole("button", { name: /保\s*存/ })).toBeEnabled();
    expect(requests).toHaveLength(1);
    expect(details).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("finishes an acknowledged save when detail refresh fails, committed=%s", async (committed) => {
    const requests = mutation("update", { changed: true, result: null }, committed);
    const { user, searches } = renderPage();
    let detailReads = 0;
    server.use(
      http.get("*/rpc/admin.user.detail", () => {
        detailReads += 1;
        return detailReads === 1
          ? HttpResponse.json([{ result: { data: adminUserDetail } }])
          : HttpResponse.json(
              [
                {
                  error: {
                    message: "详情暂时不可用",
                    code: -32603,
                    data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
                  },
                },
              ],
              { status: 500 },
            );
      }),
    );
    const form = await openEdit(user);
    const searchesBeforeSubmit = searches.mock.calls.length;
    fillField(form.getByRole("textbox", { name: "姓名" }), "更新");
    await user.click(form.getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText(/基本信息已保存，但详情刷新失败/)).toBeInTheDocument();
    expect(form.queryByRole("textbox", { name: "姓名" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /编\s*辑/ })).toBeEnabled();
    await waitFor(() => expect(searches.mock.calls.length).toBeGreaterThan(searchesBeforeSubmit));
    if (committed)
      expect(within(screen.getByRole("dialog")).getByRole("alert")).toHaveTextContent("操作已生效，但后续处理失败");
    expect(requests).toHaveLength(1);
    expect(detailReads).toBe(2);
  });

  it("blocks an empty profile submission without sending stale fields", async () => {
    const requests = mutation("update", { changed: false, result: null });
    const { user, details } = renderPage();
    const form = await openEdit(user);
    await user.click(form.getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText("请先编辑需要保存的字段")).toBeInTheDocument();
    expect(requests).toHaveLength(0);
    expect(details).toHaveBeenCalledTimes(1);
    expect(form.getByRole("textbox", { name: "姓名" })).toBeInTheDocument();
  });
  it("completes a no-op edit and submits only the normalized edited field", async () => {
    const requests = mutation("update", { changed: false, result: null });
    const { user, details } = renderPage();
    const form = await openEdit(user);
    fillField(form.getByRole("textbox", { name: "姓名" }), `  ${adminUserDetail.name}  `);
    await user.click(form.getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText("无需修改")).toBeInTheDocument();
    expect(requests).toEqual([{ "0": { username: adminUserDetail.username, data: { name: adminUserDetail.name } } }]);
    await waitFor(() => expect(details).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(form.queryByRole("textbox", { name: "姓名" })).not.toBeInTheDocument());
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("submits normalized User identity fields while preserving the password exactly", async () => {
    const requests = mutation("create", {
      changed: true,
      result: {
        username: "Mixed-Case",
        user: { username: "Mixed-Case" },
        generatedPassword: null,
      },
    });
    const { user, onSuccess } = renderForm();
    const form = await findModal("新建用户");
    fillField(form.getByRole("textbox", { name: "用户名" }), "  Mixed-Case  ");
    fillField(form.getByRole("textbox", { name: "姓名" }), "  新用户  ");
    fillField(form.getByLabelText("初始密码"), "  Secret123  ");
    await user.click(form.getAllByRole("combobox")[0]);
    await user.click(
      await screen.findByText("正式员工", {
        selector: ".ant-select-item-option-content",
      }),
    );
    await user.click(form.getByRole("button", { name: "确 定" }));

    expect(await screen.findByText("创建成功")).toBeInTheDocument();
    expect(screen.queryByText("用户创建成功 — 初始密码")).not.toBeInTheDocument();
    expect(onSuccess).toHaveBeenCalledWith("Mixed-Case");
    expect(requests).toEqual([
      {
        "0": {
          mobile: null,
          name: "新用户",
          password: "  Secret123  ",
          status: 1,
          userType: "正式员工",
          username: "Mixed-Case",
          wxId: null,
        },
      },
    ]);
  });

  it.each([
    ["blank", "   ", "   ", "请输入用户名", "请输入姓名"],
    ["overlong", "U".repeat(65), "N".repeat(65), "用户名最多64个字符", "姓名最多64个字符"],
  ])(
    "keeps %s normalized User identities in the form without sending a request",
    async (_, usernameInput, nameInput, usernameError, nameError) => {
      const requests = mutation("create", null);
      const { user, onSuccess } = renderForm();
      const form = await findModal("新建用户");
      const username = form.getByRole("textbox", { name: "用户名" });
      const name = form.getByRole("textbox", { name: "姓名" });
      await user.click(username);
      await user.paste(usernameInput);
      await user.click(name);
      await user.paste(nameInput);
      await user.click(form.getByRole("button", { name: "确 定" }));
      expect(await form.findByText(usernameError)).toBeInTheDocument();
      expect(await form.findByText(nameError)).toBeInTheDocument();
      expect(requests).toHaveLength(0);
      expect(onSuccess).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog", { name: "新建用户" })).toBeInTheDocument();
    },
  );

  it("keeps a backend conflict in the form without reporting success or replaying", async () => {
    const requests = mutationFailure("create", "用户名已存在");
    const { user, onSuccess } = renderForm();
    const form = await findModal("新建用户");
    fillField(form.getByRole("textbox", { name: "用户名" }), "occupied");
    fillField(form.getByRole("textbox", { name: "姓名" }), "新用户");
    await user.click(form.getAllByRole("combobox")[0]);
    await user.click(
      await screen.findByText("正式员工", {
        selector: ".ant-select-item-option-content",
      }),
    );
    await user.click(form.getByRole("button", { name: "确 定" }));

    expect(await screen.findByText("用户名已存在")).toBeInTheDocument();
    expect(screen.queryByText("创建成功")).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "新建用户" })).toBeInTheDocument();
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(onSuccess).not.toHaveBeenCalled();
  });
});
