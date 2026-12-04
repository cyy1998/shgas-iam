import SessionsPage from "@admin/pages/sessions";
import type { LoginRestrictionListItem, SessionListItem } from "@admin/services/session-management";
import { mockAdminRpc, mockCurrentAdminUser, type RpcResolvers } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { fireEvent, render, screen } from "~admin/test/render";
import { renderAdminApp } from "~admin/test/render-app";

export const firstPageSessions = [
  {
    principalSessionId: "ps-current",
    user: {
      id: 42,
      subjectId: "00000000-0000-4000-8000-000000000042",
      username: "zhangsan",
      name: "张三",
      accountStatus: "normal",
    },
    authMethods: ["password", "mobile"],
    authTime: Date.parse("2026-07-28T08:00:00.000Z"),
    expiresAt: Date.parse("2026-07-29T08:00:00.000Z"),
    origin: {
      ip: "203.0.113.42",
      deviceType: "mobile",
      operatingSystem: "ios",
      browser: "wechat",
    },
    isCurrentSession: true,
    isCurrentUser: true,
    record: {
      kind: "userSession" as const,
      identity: {
        kind: "userSession" as const,
        id: "ps-current",
        instance: "00000000-0000-4000-8000-000000000194",
        userSessionId: "ps-current",
        subjectIdentifier: "00000000-0000-4000-8000-000000000042",
      },
    },
  },
  {
    principalSessionId: "ps-deleted",
    user: {
      id: 43,
      subjectId: "00000000-0000-4000-8000-000000000043",
      username: "deleted-user",
      name: "已删除用户",
      accountStatus: "deleted",
    },
    authMethods: ["unknown"],
    authTime: Date.parse("2026-07-27T08:00:00.000Z"),
    expiresAt: Date.parse("2026-07-29T07:00:00.000Z"),
    origin: null,
    isCurrentSession: false,
    isCurrentUser: false,
    record: {
      kind: "userSession" as const,
      identity: {
        kind: "userSession" as const,
        id: "ps-deleted",
        instance: "00000000-0000-4000-8000-000000000194",
        userSessionId: "ps-deleted",
        subjectIdentifier: "00000000-0000-4000-8000-000000000043",
      },
    },
  },
] satisfies SessionListItem[];

export const secondPageSession = {
  principalSessionId: "ps-page-two",
  user: {
    id: null,
    subjectId: "00000000-0000-4000-8000-999999999999",
    username: null,
    name: null,
    accountStatus: "unknown",
  },
  authMethods: ["oa"],
  authTime: Date.parse("2026-07-26T08:00:00.000Z"),
  expiresAt: Date.parse("2026-07-29T06:00:00.000Z"),
  origin: {
    ip: null,
    deviceType: "unknown",
    operatingSystem: "unknown",
    browser: "other",
  },
  isCurrentSession: false,
  isCurrentUser: false,
  record: {
    kind: "userSession" as const,
    identity: {
      kind: "userSession" as const,
      id: "ps-page-two",
      instance: "00000000-0000-4000-8000-000000000194",
      userSessionId: "ps-page-two",
      subjectIdentifier: "00000000-0000-4000-8000-999999999999",
    },
  },
} satisfies SessionListItem;

export const firstPageLoginRestrictions = [
  {
    user: {
      id: 42,
      username: "zhangsan",
      name: "张三",
      accountStatus: "normal",
    },
    cause: "too_many_login_failures",
    triggerMethod: "password",
    restrictedUntil: Date.parse("2030-07-28T08:30:00.000Z"),
    remainingSeconds: 120,
  },
  {
    user: {
      id: 43,
      username: "deleted-user",
      name: "已删除用户",
      accountStatus: "deleted",
    },
    cause: "too_many_login_failures",
    triggerMethod: "unknown",
    restrictedUntil: Date.parse("2030-07-28T08:20:00.000Z"),
    remainingSeconds: 60,
  },
] satisfies LoginRestrictionListItem[];

export const [current, deleted] = firstPageSessions;

export function list<T>(result: T[], { total = result.length, pageNum = 1, revoke = true } = {}) {
  return { result, total, pageNum, pageSize: 20, pages: Math.ceil(total / 20), allowedActions: { revoke } };
}

export function open(overrides: RpcResolvers, { inShell = false } = {}) {
  const rpc = mockAdminRpc({
    "admin.sessionManagement.listSessions": () => list(firstPageSessions),
    "admin.sessionManagement.listLoginRestrictions": () => list(firstPageLoginRestrictions),
    "admin.user.search": () => ({ result: [{ id: 42, name: "张三", username: "zhangsan" }], total: 1 }),
    ...overrides,
  });
  if (inShell) server.use(mockCurrentAdminUser());
  server.use(rpc.handler);
  const app = inShell ? renderAdminApp("/iam-admin/sessions") : render(<SessionsPage />);
  return {
    ...app,
    inputs(name: string) {
      return rpc.requests
        .filter(({ procedure }) => procedure === `admin.sessionManagement.${name}`)
        .map(({ input }) => input);
    },
    click: async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name })),
    tab: async (name: string) => fireEvent.click(await screen.findByRole("tab", { name })),
  };
}

export function childOf(root: (typeof firstPageSessions)[number], clientId: string) {
  return {
    ...root,
    isCurrentSession: false,
    record: {
      kind: "clientSession" as const,
      clientId,
      protocol: "oidc" as const,
      identity: { ...root.record.identity, kind: "clientSession" as const, id: clientId, clientId },
    },
  };
}
