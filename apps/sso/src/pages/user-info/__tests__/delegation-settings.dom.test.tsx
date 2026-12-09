import { ClientDelegationStatus } from "@iam/contracts-core/delegation";
import DelegationSettings from "@sso/pages/user-info/_components/DelegationSettings";
import { HttpResponse, http } from "msw";
import { expect, test } from "vitest";
import { ok } from "~sso/test/mocks/auth";
import { delegationRecord } from "~sso/test/mocks/delegation";
import { server } from "~sso/test/mocks/server";
import { fireEvent, render, screen, waitFor, within } from "~sso/test/render";
import { registerMswLifecycle } from "~sso/test/setup-msw";

registerMswLifecycle();
test("creates a delegation with selected safe identities and refreshes the managed list", async () => {
  let submitted: Record<string, unknown> | undefined;
  const searches: unknown[] = [];
  server.use(
    http.post("*/api/iam/delegations/search", async ({ request }) => {
      searches.push(await request.json());
      return ok(submitted ? [delegationRecord] : []);
    }),
    http.get("*/api/iam/delegations/choices/clients", () =>
      HttpResponse.json({ code: 200, data: [{ id: 7, clientCode: "expenses", clientName: "报销系统" }] }),
    ),
    http.get("*/api/iam/delegations/choices/users", () =>
      HttpResponse.json({ code: 200, data: [{ id: 2, username: "bob", name: "Bob" }] }),
    ),
    http.get("*/api/iam/delegations/choices/organizations", () =>
      HttpResponse.json({ code: 200, data: [{ id: 9, orgCode: "FINANCE", orgName: "财务部" }] }),
    ),
    http.post("*/api/iam/delegations", async ({ request }) => {
      submitted = (await request.json()) as Record<string, unknown>;
      return HttpResponse.json({ code: 200, data: { changed: true, result: delegationRecord } });
    }),
  );
  render(<DelegationSettings />);
  fireEvent.click(screen.getByRole("button", { name: "新建委托" }));
  await screen.findByRole("dialog");
  for (const [label, text] of [
    ["应用", "报销系统（expenses）"],
    ["受托人", "Bob（bob）"],
    ["组织范围", "财务部（FINANCE）"],
  ]) {
    fireEvent.mouseDown(screen.getByLabelText(label));
    fireEvent.click(await screen.findByText(text));
  }
  for (const [label, value] of [
    ["开始时间", "2030-02-01 09:00"],
    ["结束时间", "2030-02-02 09:00"],
  ]) {
    const input = screen.getByLabelText(label);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    fireEvent.blur(input);
  }
  fireEvent.change(screen.getByLabelText("说明"), { target: { value: "外出代办" } });
  fireEvent.click(screen.getByRole("button", { name: "保存委托" }));
  await screen.findByRole("button", { name: "编辑" });
  expect(submitted).toMatchObject({
    clientId: 7,
    delegateeUsername: "bob",
    orgCode: "FINANCE",
    description: "外出代办",
    startTime: new Date("2030-02-01T09:00").toISOString(),
    endTime: new Date("2030-02-02T09:00").toISOString(),
  });
  expect(submitted).not.toHaveProperty("delegatorUsername");
  expect(submitted).not.toHaveProperty("delegatorUserId");
  expect(searches).toEqual([{ direction: "outgoing" }, { direction: "outgoing" }]);
  fireEvent.click(screen.getByRole("tab", { name: "委托给我的" }));
  await waitFor(() => expect(searches.at(-1)).toEqual({ direction: "incoming" }));
  for (const name of ["新建委托", "编辑", "暂停", "结束"]) {
    expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
  }
});
test("edits only mutable fields at full precision, then pauses, resumes and ends", async () => {
  let current = {
    ...delegationRecord,
    startTime: "2000-01-01T00:01:23.456Z",
    endTime: "2050-01-01T00:02:34.567Z",
  };
  const patches: unknown[] = [];
  server.use(
    http.post("*/api/iam/delegations/search", () => ok([current])),
    http.patch<never, Partial<typeof current>>("*/api/iam/delegations/42", async ({ request }) => {
      const patch = await request.json();
      patches.push(patch);
      current = { ...current, ...patch };
      return ok({ changed: true, result: current });
    }),
  );
  render(<DelegationSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.queryByLabelText("应用")).not.toBeInTheDocument();
  expect(dialog.queryByLabelText("受托人")).not.toBeInTheDocument();
  fireEvent.change(dialog.getByLabelText("说明"), { target: { value: "延期代办" } });
  fireEvent.click(dialog.getByRole("button", { name: "保存委托" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await screen.findByText("延期代办");
  fireEvent.click(screen.getByRole("button", { name: "暂停" }));
  expect(await screen.findByText("暂停（期间内）")).toBeVisible();
  fireEvent.click(await screen.findByRole("button", { name: "恢复" }));
  await screen.findByRole("button", { name: "暂停" });
  expect(screen.getByText("生效中")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "结束" }));
  fireEvent.click(await screen.findByRole("button", { name: "确认结束" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "编辑" })).not.toBeInTheDocument());
  expect(patches).toEqual([
    { startTime: "2000-01-01T00:01:23.456Z", endTime: "2050-01-01T00:02:34.567Z", description: "延期代办" },
    { status: ClientDelegationStatus.Pause },
    { status: ClientDelegationStatus.Enable },
    { status: ClientDelegationStatus.Disable },
  ]);
});

test("history filters keep expired open records manageable and ended records read-only", async () => {
  server.use(
    http.post("*/api/iam/delegations/search", () =>
      HttpResponse.json({
        code: 200,
        data: [
          {
            ...delegationRecord,
            description: "未来委托",
            startTime: "2050-01-01T00:00:00Z",
            endTime: "2050-02-01T00:00:00Z",
          },
          {
            ...delegationRecord,
            id: 43,
            description: "到期委托",
            startTime: "2000-01-01T00:00:00Z",
            endTime: "2000-02-01T00:00:00Z",
          },
          { ...delegationRecord, id: 44, description: "结束委托", status: ClientDelegationStatus.Disable },
        ],
      }),
    ),
  );
  render(<DelegationSettings />);
  await screen.findByText("到期委托");
  expect(screen.queryByText("结束委托")).not.toBeInTheDocument();
  fireEvent.mouseDown(screen.getByLabelText("委托状态筛选"));
  fireEvent.click(await screen.findByText("已结束"));
  await screen.findByText("结束委托");
  expect(screen.queryByText("到期委托")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "编辑" })).not.toBeInTheDocument();
  fireEvent.mouseDown(screen.getByLabelText("委托状态筛选"));
  fireEvent.click(await screen.findByText("已到期"));
  await screen.findByText("到期委托");
  expect(screen.getByRole("button", { name: "编辑" })).toBeEnabled();
  expect(screen.queryByText("未来委托")).not.toBeInTheDocument();
});
test.each([false, true])("keeps a pending write locked and refreshes manually after rejection=%s", async (rejected) => {
  const pending = Promise.withResolvers<void>();
  let patches = 0;
  let searches = 0;
  const notice = rejected ? "委托已结束，不能修改" : "操作结果未确认，请刷新列表确认后再操作";
  server.use(
    http.post("*/api/iam/delegations/search", () =>
      ok([
        {
          ...delegationRecord,
          status: ++searches === 2 && rejected ? ClientDelegationStatus.Disable : ClientDelegationStatus.Enable,
        },
      ]),
    ),
    http.patch("*/api/iam/delegations/42", async () => {
      patches += 1;
      await pending.promise;
      return rejected ? HttpResponse.json({ code: "ENDED", message: notice }, { status: 409 }) : HttpResponse.error();
    }),
  );
  render(<DelegationSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "暂停" }));
  try {
    await waitFor(() => expect(patches).toBe(1));
    expect(screen.getByRole("button", { name: "暂停" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
  } finally {
    pending.resolve();
  }
  expect(await screen.findByText(notice)).toBeVisible();
  expect(searches).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "刷新委托" }));
  await waitFor(() => expect(searches).toBe(2));
  if (rejected) {
    await waitFor(() => expect(screen.queryByRole("button", { name: "编辑" })).not.toBeInTheDocument());
    expect(screen.getByText(notice)).toBeVisible();
  }
  expect(patches).toBe(1);
});
