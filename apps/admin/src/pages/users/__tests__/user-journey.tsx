import UsersPage from "@admin/pages/users";
import UserFormModal from "@admin/pages/users/components/UserFormModal";
import type { UserDetailVo } from "@admin/services/user";
import { ApiErrorCode } from "@iam/contracts";
import { HttpResponse, http } from "msw";
import { type ComponentProps, useState } from "react";
import { beforeEach, vi } from "vitest";
import { adminUserDetail, adminUserSearchResult } from "~admin/test/mocks/fixtures";
import { mockAdminRpc } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { render, screen, within } from "~admin/test/render";

export function registerUserMutations() {
  beforeEach(() => {
    server.use(mockAdminRpc().handler);
  });
}
export function mutation(procedure: string, data: unknown, committed = false) {
  const requests: unknown[] = [];
  server.use(
    http.post(`*/rpc/admin.user.${procedure}`, async ({ request }) => {
      requests.push(await request.json());
      return committed
        ? HttpResponse.json(
            [
              {
                error: {
                  message: "后续失败",
                  code: -32603,
                  data: {
                    code: "INTERNAL_SERVER_ERROR",
                    httpStatus: 500,
                    serviceCode: ApiErrorCode.AdminMutationCommitted,
                  },
                },
              },
            ],
            { status: 500 },
          )
        : HttpResponse.json([{ result: { data } }]);
    }),
  );
  return requests;
}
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

export function renderPage(
  detail: typeof adminUserDetail &
    Pick<UserDetailVo, "customAttributes" | "customAttributeDefinitions"> = adminUserDetail,
) {
  const details = vi.fn((_info: { request: Request }) => HttpResponse.json([{ result: { data: detail } }]));
  const list = { result: adminUserSearchResult.result.slice(0, 1), total: 1 };
  const searches = vi.fn(() => HttpResponse.json([{ result: { data: list } }]));
  server.use(
    http.get("*/rpc/:procedures", ({ params }) => {
      const procedures = String(params.procedures).split(",");
      if (
        procedures.length !== 2 ||
        !procedures.includes("admin.user.search") ||
        !procedures.includes("admin.organizationResponsibility.searchAssignments")
      )
        return;
      searches();
      return HttpResponse.json(
        procedures.map((procedure) => ({
          result: {
            data: procedure === "admin.user.search" ? list : { items: [], total: 0, nextCursor: null },
          },
        })),
      );
    }),
    http.get("*/rpc/admin.user.detail", details),
    http.get("*/rpc/admin.user.search", searches),
    http.get("*/rpc/admin.organizationResponsibility.searchAssignments", () =>
      HttpResponse.json([{ result: { data: { items: [], total: 0, nextCursor: null } } }]),
    ),
  );
  const view = render(<UsersPage />);
  return { ...view, details, searches };
}
export async function openEdit(user: ReturnType<typeof render>["user"]) {
  await user.click((await screen.findAllByText("查看"))[0]);
  await user.click(await screen.findByRole("button", { name: /编\s*辑/ }));
  const panel = within(screen.getByRole("region", { name: "基本信息" }));
  await panel.findByRole("textbox", { name: "姓名" });
  return panel;
}
export function mutationFailure(procedure: string, messageText: string) {
  const requests: unknown[] = [];
  server.use(
    http.post(`*/rpc/admin.user.${procedure}`, async ({ request }) => {
      requests.push(await request.json());
      return HttpResponse.json(
        [
          {
            error: {
              message: messageText,
              code: -32009,
              data: { code: "CONFLICT", httpStatus: 409 },
            },
          },
        ],
        { status: 409 },
      );
    }),
  );
  return requests;
}
function Form({ onSuccess, onCommitted }: Pick<ComponentProps<typeof UserFormModal>, "onSuccess" | "onCommitted">) {
  const [open, setOpen] = useState(true);
  return <UserFormModal open={open} onOpenChange={setOpen} onSuccess={onSuccess} onCommitted={onCommitted} />;
}

export function renderForm() {
  const onSuccess = vi.fn();
  const onCommitted = vi.fn();
  return {
    ...render(<Form onSuccess={onSuccess} onCommitted={onCommitted} />),
    onSuccess,
    onCommitted,
  };
}
