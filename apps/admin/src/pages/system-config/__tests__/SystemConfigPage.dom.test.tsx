import SystemConfigPage from "@admin/pages/system-config";
import { PositionStatus } from "@iam/contracts-core";
import {
  DirectoryErrorCode,
  SYSTEM_CONFIG_DEFAULTS,
  SYSTEM_CONFIG_SECTION_KEYS,
  type SystemConfigSectionRecord as SystemConfigSection,
  SystemConfigSectionRecordSchema,
} from "@iam/contracts-directory";
import { expect, it } from "vitest";
import { fillField, selectAntdOption } from "~admin/test/mocks/factories";
import { adminPositionSearchResult } from "~admin/test/mocks/fixtures";
import { mockAdminRpc, type RpcResolvers, rpcFailure } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { fireEvent, render, screen, waitFor, within } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();

const updateTime = "2026-12-09T08:00:00.000Z";

function accountPolicy(generatedPasswordLength: number, version: number) {
  return {
    sectionKey: "account_policy",
    defaultValue: SYSTEM_CONFIG_DEFAULTS.account_policy,
    value: { generatedPasswordLength },
    version,
    updateTime,
  } satisfies SystemConfigSection;
}

function configurations(account = accountPolicy(8, 1)) {
  return SYSTEM_CONFIG_SECTION_KEYS.map((sectionKey) =>
    sectionKey === "account_policy"
      ? account
      : SystemConfigSectionRecordSchema.parse({
          sectionKey,
          defaultValue: SYSTEM_CONFIG_DEFAULTS[sectionKey],
          value: SYSTEM_CONFIG_DEFAULTS[sectionKey],
          version: 1,
          updateTime: null,
        }),
  );
}

function mountPage(resolvers: RpcResolvers = {}) {
  const rpc = mockAdminRpc({ "admin.systemConfig.list": () => configurations(), ...resolvers });
  server.use(rpc.handler);
  return { ...render(<SystemConfigPage />), ...rpc };
}

async function section(title: string) {
  return within(await screen.findByRole("region", { name: title }));
}

const saveButton = (scope: ReturnType<typeof within>) => scope.getByRole("button", { name: /^保\s*存$/ });
async function submit(scope: ReturnType<typeof within>) {
  const button = saveButton(scope);
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

const passwordField = (scope: ReturnType<typeof within>) => scope.getByRole("spinbutton", { name: "随机密码长度" });

it("loads the six sections and saves an edited value using its loaded version", async () => {
  const loading = Promise.withResolvers<SystemConfigSection[]>();
  const saving = Promise.withResolvers<{ changed: boolean; result: SystemConfigSection }>();
  const { collectMutationRequests } = mountPage({
    "admin.systemConfig.list": () => loading.promise,
    "admin.systemConfig.update": () => saving.promise,
  });
  expect(screen.getByLabelText("正在加载系统配置")).toBeVisible();
  loading.resolve(configurations(accountPolicy(12, 3)));

  const account = await section("账号与密码策略");
  for (const title of ["登录失败锁定", "短信验证码与限流", "人机校验与图形验证码", "会话有效期", "供应商注册"]) {
    expect(screen.getByRole("region", { name: title })).toBeVisible();
  }
  expect(passwordField(account)).toHaveValue("12");
  expect(saveButton(account)).toBeDisabled();
  expect(saveButton(account)).toHaveAccessibleDescription("修改配置后可保存。");

  fillField(passwordField(account), "16");
  await submit(account);
  await waitFor(() =>
    expect(collectMutationRequests()).toEqual([
      {
        procedure: "admin.systemConfig.update",
        method: "POST",
        input: {
          sectionKey: "account_policy",
          expectedVersion: 3,
          value: { generatedPasswordLength: 16 },
        },
      },
    ]),
  );
  expect(saveButton(account)).toBeDisabled();
  expect(saveButton(account)).toHaveAccessibleDescription("正在保存配置。");
  saving.resolve({ changed: true, result: accountPolicy(16, 4) });
  expect(await account.findByText("版本 4")).toBeVisible();
  expect(await screen.findByText("配置已保存")).toBeVisible();
  expect(saveButton(account)).toBeDisabled();
});

it("blocks SMS limits when the daily limit is lower than the hourly limit", async () => {
  const { collectMutationRequests } = mountPage();
  const sms = await section("短信验证码与限流");
  fillField(sms.getByRole("spinbutton", { name: "每日发送上限" }), "4");
  await submit(sms);
  expect(await sms.findByText("每日上限不能低于每小时上限")).toBeVisible();
  expect(collectMutationRequests()).toEqual([]);
});

it("requires an integer password length within the configured bounds", async () => {
  const { collectMutationRequests } = mountPage();
  const account = await section("账号与密码策略");
  fillField(passwordField(account), "8.5");
  await submit(account);
  expect(await account.findByText("请输入整数")).toBeVisible();
  fillField(passwordField(account), "65");
  await submit(account);
  expect(await account.findByText("请输入不大于 64 的整数")).toBeVisible();
  expect(collectMutationRequests()).toEqual([]);
});

it("restores defaults locally and persists them only on save", async () => {
  const { collectMutationRequests } = mountPage({
    "admin.systemConfig.list": () => configurations(accountPolicy(16, 2)),
    "admin.systemConfig.update": () => ({ changed: true, result: accountPolicy(8, 3) }),
  });
  const account = await section("账号与密码策略");
  fireEvent.click(account.getByRole("button", { name: "恢复默认" }));
  expect(passwordField(account)).toHaveValue("8");
  expect(collectMutationRequests()).toEqual([]);
  await submit(account);
  expect(await account.findByText("版本 3")).toBeVisible();
  expect(collectMutationRequests().map(({ input }) => input)).toEqual([
    { sectionKey: "account_policy", expectedVersion: 2, value: { generatedPasswordLength: 8 } },
  ]);
});

it("resynchronizes the form when a save reports no change", async () => {
  mountPage({ "admin.systemConfig.update": () => ({ changed: false, result: accountPolicy(8, 1) }) });
  const account = await section("账号与密码策略");
  fillField(passwordField(account), "12");
  await submit(account);
  expect(await screen.findByText("配置未发生变化")).toBeVisible();
  expect(passwordField(account)).toHaveValue("8");
  expect(saveButton(account)).toBeDisabled();
});

it("reloads a conflicted section and preserves the draft in a different section", async () => {
  let version = 2;
  const { collectMutationRequests } = mountPage({
    "admin.systemConfig.list": () => configurations(accountPolicy(version === 2 ? 12 : 16, version)),
    "admin.systemConfig.update": (input) => {
      if (input.expectedVersion === 2) {
        version = 3;
        return rpcFailure(409, DirectoryErrorCode.SystemConfigVersionConflict);
      }
      return { changed: true, result: accountPolicy(18, 4) };
    },
  });
  const account = await section("账号与密码策略");
  const login = await section("登录失败锁定");
  const loginThreshold = login.getByRole("spinbutton", { name: "登录失败阈值" });
  fillField(loginThreshold, "6");
  fillField(passwordField(account), "18");
  await submit(account);
  expect(await account.findByRole("alert")).toHaveTextContent("此区段已被其他管理员更新");
  expect(saveButton(account)).toBeDisabled();

  fireEvent.click(account.getByRole("button", { name: "重新加载" }));
  expect(await account.findByText("版本 3")).toBeVisible();
  expect(passwordField(account)).toHaveValue("16");
  expect(saveButton(account)).toBeDisabled();
  expect(loginThreshold).toHaveValue("6");
  expect(saveButton(login)).toBeEnabled();

  fillField(passwordField(account), "18");
  await submit(account);
  expect(await account.findByText("版本 4")).toBeVisible();
  expect(collectMutationRequests().map(({ input }) => input)).toEqual([
    { sectionKey: "account_policy", expectedVersion: 2, value: { generatedPasswordLength: 18 } },
    { sectionKey: "account_policy", expectedVersion: 3, value: { generatedPasswordLength: 18 } },
  ]);
});

it("queries enabled positions, retains the configured code, and warns when editing the welcome SMS", async () => {
  const { collectMutationRequests, requests } = mountPage({
    "admin.position.search": () => adminPositionSearchResult,
    "admin.systemConfig.update": ({ sectionKey, value }) => ({
      changed: true,
      result: { sectionKey, value, defaultValue: SYSTEM_CONFIG_DEFAULTS.purveyor_registration, version: 2, updateTime },
    }),
  });
  const registration = await section("供应商注册");
  const position = registration.getByRole("combobox", { name: "默认岗位" });
  expect(registration.getByText("P001（当前配置）")).toBeVisible();
  await selectAntdOption(position, "财务经理（FIN-001）");
  expect(requests.find(({ procedure }) => procedure === "admin.position.search")?.input).toMatchObject({
    conditions: { exactConditions: { statuses: [PositionStatus.Enable] } },
  });
  expect(registration.queryByText(/模板白名单/)).not.toBeInTheDocument();
  fillField(registration.getByRole("textbox", { name: "欢迎短信签名" }), "新短信签名");
  expect(await registration.findByRole("alert")).toHaveTextContent("外部短信网关已审核的模板白名单");

  const portal = registration.getByRole("textbox", { name: "供应商门户 URL" });
  fillField(portal, "ftp://example.test/portal");
  await submit(registration);
  expect(await registration.findByText("请输入包含主机名的 HTTP(S) URL")).toBeVisible();
  expect(collectMutationRequests()).toEqual([]);

  fillField(portal, "https://example.test/portal");
  await submit(registration);
  expect(await registration.findByText("版本 2")).toBeVisible();
  expect(collectMutationRequests().map(({ input }) => input)).toEqual([
    {
      sectionKey: "purveyor_registration",
      expectedVersion: 1,
      value: {
        defaultPositionCode: "FIN-001",
        welcomeSignName: "新短信签名",
        portalUrl: "https://example.test/portal",
      },
    },
  ]);
});

it("clears manual field validation errors when the field is corrected", async () => {
  const { collectMutationRequests } = mountPage({
    "admin.systemConfig.update": () => rpcFailure(409, DirectoryErrorCode.SystemConfigVersionConflict),
  });
  const sms = await section("短信验证码与限流");
  const ttlField = sms.getByRole("spinbutton", { name: "验证码有效期" });
  const dailyField = sms.getByRole("spinbutton", { name: "每日发送上限" });

  fillField(ttlField, "0");
  fillField(dailyField, "0");
  await submit(sms);
  expect(await sms.findByText("每日上限不能低于每小时上限")).toBeVisible();
  expect(sms.getAllByText("请输入不小于 1 的整数").length).toBeGreaterThanOrEqual(1);
  expect(collectMutationRequests()).toEqual([]);

  fillField(ttlField, "300");
  fillField(dailyField, "15");
  await submit(sms);
  expect(await sms.findByRole("alert")).toHaveTextContent("此区段已被其他管理员更新");
  await waitFor(() => {
    expect(sms.queryAllByText("请输入不小于 1 的整数")).toEqual([]);
    expect(sms.queryByText("每日上限不能低于每小时上限")).not.toBeInTheDocument();
  });
});
