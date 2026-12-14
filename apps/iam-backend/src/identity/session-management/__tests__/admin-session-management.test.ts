import { expect, mock, test } from "bun:test";
import { UserStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import {
  type AdminSessionInventoryItem,
  type AdminSessionQueryDeps,
  createAdminSessionQueries,
} from "../admin-queries";

function unexpectedTestCall(): never {
  throw new Error("Unexpected call to a test dependency");
}

const actor = { actorUserId: 7, principalSessionId: "current" };
const firstPage = { pageNum: 1, pageSize: 20 };
const subjectIdentifier = "00000000-0000-4000-8000-000000000007";
const currentUser = {
  id: 7,
  subjectIdentifier,
  username: "alice",
  name: "Alice",
  status: UserStatus.Enable,
  isDelete: false,
};
function fixture(overrides: Partial<AdminSessionQueryDeps> = {}) {
  return {
    service: createAdminSessionQueries({
      listPrincipalSessions: unexpectedTestCall,
      listRestrictions: unexpectedTestCall,
      getSessionManagementUserSummaries: async () => [currentUser],
      getSessionManagementUserSummariesBySubjectIdentifiers: async () => [currentUser],
      ...overrides,
    }),
  };
}
function session(principalSessionId = "current", properties: Partial<AdminSessionInventoryItem> = {}) {
  return {
    principalSessionId,
    record: { kind: "userSession" as const },
    principal: { subjectId: subjectIdentifier },
    authTime: 100,
    expiresAt: 200,
    amr: ["pwd"],
    ...properties,
  };
}

test("pages application sessions within the requested root and returns only public fields", async () => {
  const record = {
    kind: "clientSession",
    clientSessionId: "client-session",
    clientId: "app",
    protocol: "oidc",
  } as const;
  const listPrincipalSessions = mock(async () => ({
    total: 30,
    items: [
      {
        ...session("current", {
          record,
          amr: ["pwd", "sms", "custom", "pwd"],
          origin: { ip: "203.0.113.7", userAgent: "iPhone MicroMessenger/8.0.0" },
        }),
        externalTokenLookupHash: "internal-hash",
      },
    ],
  }));
  const { service } = fixture({ listPrincipalSessions });
  const result = await service.listSessions(
    { pageNum: 2, pageSize: 20, userId: 7, kind: "clientSession", userSessionId: "root-id" },
    actor,
  );
  expect(listPrincipalSessions).toHaveBeenCalledWith({
    offset: 20,
    limit: 20,
    kind: "clientSession",
    userSessionId: "root-id",
    subjectIdentifier,
  });
  expect(result).toEqual({
    result: [
      {
        principalSessionId: "current",
        record,
        user: { id: 7, subjectId: subjectIdentifier, username: "alice", name: "Alice", accountStatus: "normal" },
        authMethods: ["password", "mobile", "unknown"],
        authTime: 100,
        expiresAt: 200,
        origin: { ip: "203.0.113.7", deviceType: "mobile", operatingSystem: "ios", browser: "wechat" },
        isCurrentSession: false,
        isCurrentUser: true,
      },
    ],
    total: 30,
    pageNum: 2,
    pageSize: 20,
    pages: 2,
  });
});

test("preserves inventory order at equal expiry and reduces origin to coarse families", async () => {
  const origins = [
    ["Windows Chrome/126.0 Edg/126.0", "desktop", "windows", "edge"],
    ["Macintosh Safari/605.1.15", "desktop", "macos", "safari"],
    ["Linux Android Mobile Chrome/126.0", "mobile", "android", "chrome"],
    ["Linux Android Tablet Chrome/126.0", "tablet", "android", "chrome"],
    ["X11 Linux Firefox/127.0", "desktop", "linux", "firefox"],
    ["curl/8.8.0", "unknown", "unknown", "other"],
  ] as const;
  const items = origins.map(([userAgent], i) => session(`ps-${i}`, { amr: ["oa", "wechat"], origin: { userAgent } }));
  const { service } = fixture({ listPrincipalSessions: async () => ({ items, total: items.length }) });
  const page = await service.listSessions(firstPage, actor);
  expect(page.result.map((item) => item.principalSessionId)).toEqual(items.map((item) => item.principalSessionId));
  expect(page.result.map((item) => item.authMethods)).toEqual(items.map(() => ["oa", "wechat"]));
  expect(page.result.map((item) => item.origin)).toEqual(
    origins.map(([, deviceType, operatingSystem, browser]) => ({ ip: null, deviceType, operatingSystem, browser })),
  );
});

test("propagates a failed user-summary lookup instead of inventing an unknown user", async () => {
  const failure = new Error("database unavailable");
  const { service } = fixture({
    listPrincipalSessions: async () => ({ items: [session()], total: 1 }),
    getSessionManagementUserSummaries: unexpectedTestCall,
    getSessionManagementUserSummariesBySubjectIdentifiers: async () => {
      throw failure;
    },
  });
  expect(await captureRejection(service.listSessions(firstPage, actor))).toBe(failure);
});

test.each(["session inventory", "restriction inventory"] as const)(
  "maps unavailable %s to 503 without recording an effect",
  async (operation) => {
    const cause = new Error("PostgreSQL unavailable");
    const unavailable = async () => {
      throw cause;
    };
    const { service } = fixture({
      listPrincipalSessions: unavailable,
      listRestrictions: unavailable,
    });
    const commands = {
      "session inventory": () => service.listSessions(firstPage, actor),
      "restriction inventory": () => service.listLoginRestrictions(firstPage),
    };
    expect(await captureRejection(commands[operation]())).toMatchObject({ httpStatus: 503, cause });
  },
);
