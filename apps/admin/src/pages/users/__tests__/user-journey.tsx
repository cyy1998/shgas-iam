import UsersPage from "@admin/pages/users";
import { adminUsers } from "~admin/test/mocks/fixtures";
import { mockAdminRpc, type RpcResolvers } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { fireEvent, render, screen, within } from "~admin/test/render";

export const locationAttribute = {
  entityType: "user",
  code: "office_location",
  valueType: "text",
  displayName: "办公地点",
  enabled: true,
  orderNum: 0,
  description: null,
  options: [],
} as const;

export function renderUsers(overrides: RpcResolvers = {}) {
  const rpc = mockAdminRpc({
    "admin.user.search": () => ({ result: [adminUsers[0]], total: 1 }),
    "admin.organizationResponsibility.searchAssignments": () => ({ items: [], total: 0, nextCursor: null }),
    "admin.audit.search": () => ({ result: [], total: 0 }),
    ...overrides,
  });
  server.use(rpc.handler);
  return {
    ...render(<UsersPage />, { path: "/users", initialEntry: "/users" }),
    ...rpc,
    calls: (procedure: string) => rpc.requests.filter((call) => call.procedure === procedure).map(({ input }) => input),
  };
}

export async function openProfile() {
  fireEvent.click((await screen.findAllByRole("button", { name: "查看" }))[0]);
  const profile = within(await screen.findByRole("region", { name: "基本信息" }));
  return profile;
}

export async function openEdit() {
  const profile = await openProfile();
  fireEvent.click(screen.getByRole("button", { name: /^编\s*辑$/ }));
  await profile.findByRole("textbox", { name: "姓名" });
  return profile;
}
