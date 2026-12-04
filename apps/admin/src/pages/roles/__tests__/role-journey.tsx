import RolesPage from "@admin/pages/roles";
import type { RoleDetailVo } from "@admin/services/role";
import { ClientStatus, RoleKind, RoleType } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { HttpResponse, http } from "msw";
import { beforeEach, vi } from "vitest";
import { mockAdminRpc } from "~admin/test/mocks/rpc";
import { scopedOrganizationOptions } from "~admin/test/mocks/scoped-management";
import { server } from "~admin/test/mocks/server";
import { render, screen, within } from "~admin/test/render";

export const role: RoleDetailVo = {
  id: 1,
  roleCode: "reader",
  roleName: "阅读角色",
  description: null,
  status: 1,
  statusText: "正常",
  roleKind: RoleKind.Basic,
  roleType: RoleType.Client,
  clientId: 1,
  isDelete: false,
  client: { id: 1, clientCode: "iam-admin", clientName: "管理端", status: ClientStatus.Enable },
  assignmentCount: 1,
  members: [],
  containers: [],
  createTime: "2026-01-01T00:00:00Z",
  updateTime: "2026-01-01T00:00:00Z",
};
export const assignment = {
  id: 10,
  roleId: 1,
  targetType: "organization",
  targetTypeText: "组织",
  target: { name: "总部", code: "ROOT" },
  includeDescendants: false,
  scopeText: "仅当前对象",
  createTime: "2026-01-01T00:00:00Z",
};
export const reads = { detail: vi.fn(), search: vi.fn(), assignments: vi.fn() };

export function registerRoleMutationFixture() {
  beforeEach(() => {
    for (const read of Object.values(reads)) read.mockReset();
    server.use(
      mockAdminRpc({
        "admin.role.detail": (input) => reads.detail(input) ?? role,
        "admin.role.search": (input) => {
          const result = reads.search(input) ?? [role];
          return { result, total: result.length };
        },
        "admin.role.assignments.search": () => {
          reads.assignments();
          return { result: [assignment], total: 1 };
        },
        "admin.client.search": () => ({ result: [role.client], total: 1 }),
        "admin.organization.selector": () => scopedOrganizationOptions,
        "admin.audit.search": () => ({ result: [], total: 0, pageNum: 1, pageSize: 10 }),
      }).handler,
    );
  });
}
export function mutation(procedure: string, changed = true, status?: number, committed = false) {
  const requests: unknown[] = [];
  server.use(
    http.post(`*/rpc/admin.role.${procedure}`, async ({ request }) => {
      requests.push(await request.json());
      return status
        ? HttpResponse.json(
            [
              {
                error: {
                  message: "角色写入失败",
                  code: -32603,
                  data: {
                    httpStatus: status,
                    ...(committed ? { serviceCode: DirectoryErrorCode.AdminMutationCommitted } : {}),
                  },
                },
              },
            ],
            { status },
          )
        : HttpResponse.json([
            {
              result: {
                data: { changed, result: procedure === "create" ? role : null },
              },
            },
          ]);
    }),
  );
  return requests;
}

export async function page() {
  const view = render(<RolesPage />);
  await screen.findByText(role.roleName);
  return view;
}
export async function assignments() {
  const view = await page();
  await view.user.click(screen.getByRole("button", { name: "详情" }));
  await screen.findByText("总部");
  return view;
}
export async function editRole() {
  const view = await page();
  await view.user.click(screen.getByRole("button", { name: "编辑" }));
  await screen.findByRole("textbox", { name: "角色名称" });
  return view;
}

export function profile() {
  return within(screen.getByRole("region", { name: "基本信息" }));
}
