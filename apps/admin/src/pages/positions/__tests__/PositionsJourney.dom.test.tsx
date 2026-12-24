import PositionsPage from "@admin/pages/positions";
import { PositionStatus } from "@iam/contracts-core";
import { expect, it } from "vitest";
import { confirmModal, fillField, findModal, selectAntdOption, submitModal } from "~admin/test/mocks/factories";
import { adminPositions } from "~admin/test/mocks/fixtures";
import { mockAdminRpc, type RpcResolvers, rpcFailure } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { act, fireEvent, render, screen, waitFor, within } from "~admin/test/render";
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
  const save = () => submitModal(form);
  await save();
  expect(await screen.findByText("岗位不存在")).toBeVisible();
  expect(name).toHaveValue(" 修改后的岗位 ");
  expect(screen.queryByText("更新成功")).not.toBeInTheDocument();
  expect(inputs("admin.position.update")).toHaveLength(1);
  const searchesBefore = inputs("admin.position.search").length;
  await save();
  expect(await screen.findByText("更新成功")).toBeVisible();
  await waitFor(() => expect(inputs("admin.position.search").length).toBeGreaterThan(searchesBefore));
  const expected = { posCode: position.posCode, data: { posName: "修改后的岗位", description: position.description } };
  expect(inputs("admin.position.update")).toEqual([expected, expected]);

  form = await edit();
  await selectAntdOption(form.getByRole("combobox", { name: "状态" }), "暂停");
  await save();
  expect(await screen.findByText("无需修改")).toBeVisible();
  expect(inputs("admin.position.update").at(-1)).toMatchObject({ data: { status: PositionStatus.Pause } });
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

it.each([true, false])("reports the result of status changes (changed=%s) and confirms deletion", async (changed) => {
  const { inputs, user } = mountPositions({
    "admin.position.updateStatus": () => ({ ...done, changed }),
    "admin.position.previewDelete": () => ({
      state: "ready",
      target: { kind: "position", id: position.id, code: position.posCode, name: position.posName },
      version: "preview",
      employments: [],
      assignments: [],
      delegations: [],
    }),
    "admin.position.confirmDelete": () => done,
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
  expect(inputs("admin.position.confirmDelete")).toEqual([
    { posCode: position.posCode, targetId: position.id, version: "preview" },
  ]);
  expect(inputs("admin.position.delete")).toEqual([]);
});

it("isolates edits across positions and opens a blank creation form", async () => {
  const other = { ...position, id: 2, posCode: "ENG-001", posName: "工程师", description: "工程岗位" };
  const { user } = mountPositions({
    "admin.position.search": () => ({ result: [position, other], total: 2 }),
    "admin.position.detail": ({ posCode }) => (posCode === position.posCode ? position : other),
  });
  const editPosition = async (name: string) => {
    const row = within(await screen.findByRole("row", { name: new RegExp(name) }));
    await user.click(row.getByRole("button", { name: "编辑" }));
    return findModal("编辑岗位");
  };

  const first = await editPosition(position.posName);
  expect(first.getByRole("textbox", { name: "岗位编码" })).toHaveAccessibleDescription("岗位编码创建后不可修改。");
  fillField(first.getByRole("textbox", { name: "岗位名称" }), "未提交修改");
  await user.click(first.getByRole("button", { name: /取\s*消/ }));
  const second = await editPosition(other.posName);
  expect(second.getByRole("textbox", { name: "岗位名称" })).toHaveValue(other.posName);
  expect(second.getByRole("textbox", { name: "描述" })).toHaveValue(other.description);
  await user.click(second.getByRole("button", { name: /取\s*消/ }));

  await user.click(screen.getByRole("button", { name: "新建岗位" }));
  const create = await findModal("新建岗位");
  expect(create.getByRole("textbox", { name: "岗位编码" })).toHaveValue("");
  expect(create.getByRole("textbox", { name: "岗位名称" })).toHaveValue("");
  expect(create.getByRole("textbox", { name: "描述" })).toHaveValue("");
});

it("keeps creation open when an earlier edit request completes", async () => {
  const pending = Promise.withResolvers<typeof position>();
  const { inputs, user } = mountPositions({ "admin.position.detail": () => pending.promise });
  try {
    await user.click(await screen.findByRole("button", { name: "编辑" }));
    await waitFor(() => expect(inputs("admin.position.detail")).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "新建岗位" }));
    const create = await findModal("新建岗位");
    fillField(create.getByRole("textbox", { name: "岗位名称" }), "新岗位草稿");
    await act(async () => {
      pending.resolve(position);
    });
    expect(create.getByRole("textbox", { name: "岗位名称" })).toHaveValue("新岗位草稿");
    expect(screen.queryByText("编辑岗位")).not.toBeInTheDocument();
  } finally {
    pending.resolve(position);
  }
});

it("fetches the last available page when the selected page becomes empty", async () => {
  const remaining = { ...position, posName: "回退后可见的岗位" };
  let shrunk = false;
  const { inputs, user } = mountPositions({
    "admin.position.search": ({ pageNum }) => {
      if (pageNum === 2) {
        shrunk = true;
        return { result: [], total: 1 };
      }
      return shrunk ? { result: [remaining], total: 1 } : { result: [position], total: 42 };
    },
  });
  await screen.findByRole("row", { name: /财务经理/ });
  const searchCount = inputs("admin.position.search").length;
  await user.click(screen.getByRole("button", { name: "下一页" }));
  expect(await screen.findByRole("row", { name: /回退后可见的岗位/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: "下一页" })).not.toBeInTheDocument();
  await waitFor(() =>
    expect(inputs("admin.position.search").slice(searchCount)).toMatchObject([{ pageNum: 2 }, { pageNum: 1 }]),
  );
});

it("ignores a late list failure and retries an error from the latest search", async () => {
  const slow = Promise.withResolvers<ReturnType<typeof rpcFailure>>();
  const responseReceived = Promise.withResolvers<void>();
  const onResponse = ({ request }: { request: Request }) => {
    if (decodeURIComponent(request.url).includes("缓慢搜索")) responseReceived.resolve();
  };
  server.events.on("response:mocked", onResponse);
  let recover = false;
  const { inputs, user } = mountPositions({
    "admin.position.search": ({ conditions }) => {
      const text = conditions?.fuzzyConditions?.text;
      if (!text) return { result: [position], total: 1 };
      if (text === "缓慢搜索") return slow.promise;
      if (text === "查询故障" && !recover) return rpcFailure(503, undefined, "岗位服务暂不可用");
      return { result: [{ ...position, posName: text }], total: 1 };
    },
  });
  try {
    await screen.findByRole("row", { name: /财务经理/ });
    const input = screen.getByRole("searchbox", { name: "搜索岗位" });
    const submitSearch = async (value: string) => {
      fillField(input, value);
      await user.type(input, "{Enter}");
    };

    await submitSearch("缓慢搜索");
    await waitFor(() =>
      expect(inputs("admin.position.search").at(-1)).toMatchObject({
        conditions: { fuzzyConditions: { text: "缓慢搜索" } },
      }),
    );
    await submitSearch("最新结果");
    expect(await screen.findByRole("row", { name: /最新结果/ })).toBeVisible();
    await act(async () => {
      slow.resolve(rpcFailure(503, undefined, "过时的错误"));
      await responseReceived.promise;
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("过时的错误")).not.toBeInTheDocument();
    expect(screen.getByRole("row", { name: /最新结果/ })).toBeVisible();

    await submitSearch("查询故障");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("岗位列表加载失败");
    recover = true;
    await user.click(within(alert).getByRole("button", { name: /重\s*试/ }));
    expect(await screen.findByRole("row", { name: /查询故障/ })).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  } finally {
    slow.resolve(rpcFailure(503));
    server.events.removeListener("response:mocked", onResponse);
  }
});
