import OrganizationResponsibilityTypeCatalogPage from "@admin/pages/organization-responsibilities/OrganizationResponsibilityTypeCatalogPage";
import type { OrganizationResponsibilityTypeView } from "@admin/services/organization-responsibility";
import { OrganizationResponsibilityAssignmentCardinality } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { expect, it } from "vitest";
import { fillField, selectAntdOption } from "~admin/test/mocks/factories";
import { mockAdminRpc, rpcFailure } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { fireEvent, render, screen, waitFor, within } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();

const { Single, Multiple } = OrganizationResponsibilityAssignmentCardinality;
const reviewer: OrganizationResponsibilityTypeView = {
  code: "risk_reviewer",
  name: "风险核查员",
  description: null,
  assignmentCardinality: Single,
  displayOrder: 0,
  enabled: true,
};

function mountCatalog(initialTypes: OrganizationResponsibilityTypeView[] = [reviewer]) {
  let types = initialTypes;
  const rpc = mockAdminRpc({
    "admin.organizationResponsibility.listTypes": () => types,
    "admin.organizationResponsibility.createType": ({ description = null, displayOrder = 0, ...input }) => {
      const result = { ...input, description, displayOrder, enabled: true };
      types = [...types, result];
      return { changed: true, result };
    },
    "admin.organizationResponsibility.updateType": ({ code, patch }) => {
      types = types.map((type) => (type.code === code ? { ...type, ...patch } : type));
      return { changed: true, result: null };
    },
    "admin.organizationResponsibility.setTypeEnabled": ({ code, enabled }) => {
      types = types.map((type) => (type.code === code ? { ...type, enabled } : type));
      return { changed: true, result: null };
    },
  });
  server.use(rpc.handler);
  return {
    ...render(<OrganizationResponsibilityTypeCatalogPage />),
    mutations: () => rpc.collectMutationRequests().map(({ procedure, input }) => [procedure.split(".").at(-1), input]),
  };
}

async function editType() {
  fireEvent.click(await screen.findByRole("button", { name: /编\s*辑/ }));
  return within(await screen.findByRole("dialog", { name: "编辑责任类型" }));
}

const submit = (dialog: ReturnType<typeof within>) => dialog.getByRole("button", { name: /保\s*存/ });

it("validates the code and creates a new type with a default order and null blank description", async () => {
  const { mutations } = mountCatalog([]);
  fireEvent.click(await screen.findByRole("button", { name: "新建责任类型" }));
  const dialog = within(await screen.findByRole("dialog", { name: "新建责任类型" }));
  fireEvent.click(submit(dialog));
  expect(await dialog.findByText("请输入责任类型编码")).toBeVisible();
  expect(dialog.queryByText(/Invalid input/i)).not.toBeInTheDocument();

  const code = dialog.getByRole("textbox", { name: "编码" });
  fillField(code, "Risk Reviewer");
  fillField(dialog.getByRole("textbox", { name: "名称" }), "风险核查员");
  fillField(dialog.getByRole("textbox", { name: "说明" }), "  ");
  await selectAntdOption(dialog.getByRole("combobox", { name: "任命基数" }), "单人");
  fireEvent.click(submit(dialog));
  expect(await dialog.findByText(/编码须以小写字母开头/)).toBeVisible();
  expect(mutations()).toEqual([]);

  fillField(code, reviewer.code);
  fireEvent.click(submit(dialog));
  const row = within(await screen.findByRole("row", { name: /risk_reviewer/ }));
  expect(row.getByRole("cell", { name: "启用" })).toBeVisible();
  expect(row.getByRole("cell", { name: "单人" })).toBeVisible();
  expect(mutations()).toEqual([
    [
      "createType",
      {
        code: "risk_reviewer",
        name: "风险核查员",
        description: null,
        assignmentCardinality: "single",
        displayOrder: 0,
      },
    ],
  ]);
});

it("edits mutable fields, changes cardinality in either direction, and skips empty patches", async () => {
  const { mutations } = mountCatalog();
  await screen.findByRole("cell", { name: reviewer.code });
  const dialog = await editType();
  expect(dialog.getByRole("textbox", { name: "编码" })).toHaveAttribute("readonly");
  fireEvent.click(submit(dialog));
  expect(await screen.findByText("无需修改")).toBeVisible();
  expect(mutations()).toEqual([]);

  fillField(dialog.getByRole("textbox", { name: "名称" }), "风险审核员");
  fillField(dialog.getByRole("textbox", { name: "说明" }), "负责审核风险");
  fillField(dialog.getByRole("spinbutton", { name: "展示顺序" }), "-5");
  await selectAntdOption(dialog.getByRole("combobox", { name: "任命基数" }), "多人");
  fireEvent.click(submit(dialog));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  const row = within(await screen.findByRole("row", { name: /risk_reviewer/ }));
  expect(row.getByRole("cell", { name: "风险审核员" })).toBeVisible();
  expect(row.getByRole("cell", { name: "负责审核风险" })).toBeVisible();
  expect(row.getByRole("cell", { name: "多人" })).toBeVisible();
  expect(row.getByRole("cell", { name: "-5" })).toBeVisible();

  const second = await editType();
  fillField(second.getByRole("textbox", { name: "说明" }), "");
  await selectAntdOption(second.getByRole("combobox", { name: "任命基数" }), "单人");
  fireEvent.click(submit(second));
  expect(await row.findByRole("cell", { name: "单人" })).toBeVisible();
  expect(row.getByRole("cell", { name: "—" })).toBeVisible();
  expect(mutations()).toEqual([
    [
      "updateType",
      {
        code: "risk_reviewer",
        patch: { name: "风险审核员", description: "负责审核风险", assignmentCardinality: "multiple", displayOrder: -5 },
      },
    ],
    ["updateType", { code: "risk_reviewer", patch: { assignmentCardinality: "single", description: null } }],
  ]);
});

it("requires confirmation before changing the type's enabled state and refreshes the row", async () => {
  const { user, mutations } = mountCatalog();
  await screen.findByRole("cell", { name: reviewer.code });
  await user.click(screen.getByRole("button", { name: /停\s*用/ }));
  expect(await screen.findByText("确认停用责任类型「风险核查员」？")).toBeVisible();
  expect(mutations()).toEqual([]);

  await user.click(screen.getByRole("button", { name: /^确\s*认$/ }));
  const enable = await screen.findByRole("button", { name: /启\s*用/ });
  expect(await screen.findByRole("cell", { name: "停用" })).toBeVisible();
  await waitFor(() => expect(enable).toBeEnabled());
  await user.click(enable);
  await user.click(await screen.findByRole("button", { name: /^确\s*认$/ }));
  expect(await screen.findByRole("button", { name: /停\s*用/ })).toBeVisible();
  expect(mutations()).toEqual([
    ["setTypeEnabled", { code: "risk_reviewer", enabled: false }],
    ["setTypeEnabled", { code: "risk_reviewer", enabled: true }],
  ]);
});

it("keeps the edit open and explains a 409 cardinality conflict", async () => {
  const rpc = mockAdminRpc({
    "admin.organizationResponsibility.listTypes": () => [{ ...reviewer, assignmentCardinality: Multiple }],
    "admin.organizationResponsibility.updateType": () =>
      rpcFailure(409, DirectoryErrorCode.OrganizationResponsibilityTypeCardinalityConflict),
  });
  server.use(rpc.handler);
  render(<OrganizationResponsibilityTypeCatalogPage />);
  const dialog = await editType();
  await selectAntdOption(dialog.getByRole("combobox", { name: "任命基数" }), "单人");
  fireEvent.click(submit(dialog));

  expect(await screen.findByText("同一目标组织存在多条开放任命，无法改为单人")).toBeVisible();
  expect(dialog.getByRole("button", { name: /保\s*存/ })).toBeVisible();
  expect(rpc.collectMutationRequests().map(({ input }) => input)).toEqual([
    { code: "risk_reviewer", patch: { assignmentCardinality: "single" } },
  ]);
});
