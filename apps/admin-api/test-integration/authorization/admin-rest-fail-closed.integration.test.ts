import { describe, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createAdminRootAuthenticationHandlers } from "@admin-api/middlewares/authentication.handler";
import { createAdminMiddlewares } from "@admin-api/routes/admin/_middleware";
import { createAuditAdapter } from "@admin-api/routes/admin/audit/audit.adapter";
import { createAuditRoute } from "@admin-api/routes/admin/audit/audit.index";
import {
  createAdminAuthorizationContextHandler,
  createAdminRestAuthorizationHandler,
} from "@admin-api/services/admin-authorization/admin-authorization.context";
import { createAdminAuthorizationPolicy } from "@admin-api/services/admin-authorization/admin-authorization.policy";
import type { AdminRestOperationSurface } from "@admin-api/services/admin-authorization/admin-rest-operation.surface";
import { createAuditRepository } from "@admin-api/services/audit/audit.repository";
import { createAdminAuditService } from "@admin-api/services/audit/audit.service";
import type { UserDetailDto } from "@admin-api/services/user/user.type";
import createApp from "@iam/api-core/core/create-app";
import { createRouter } from "@iam/api-core/core/create-router";
import { CommonErrorCode, UserStatus, UserType } from "@iam/contracts-core";
import { useDrizzlePostgresTestHarness } from "@iam/db/testing";
import { createSubjectAccessOperations, encodeSubjectAccessContext } from "@iam/subject-access";
import pino from "pino";
import appConfig from "~admin-api/app.config";

const auditSearch = { method: "POST", operationId: "admin.audit.search", path: "/audit-logs/search" } as const;
const surface = {
  endpoints: [auditSearch],
  match(method, path) {
    return method === auditSearch.method && path === auditSearch.path ? { ...auditSearch, params: {} } : null;
  },
} satisfies AdminRestOperationSurface;
const forbidden = { code: CommonErrorCode.Forbidden, message: "无管理端操作权限" };

describe("Admin REST authorization in createApp", () => {
  const getPostgres = useDrizzlePostgresTestHarness();

  function fixture({
    roles = ["iam:admin"],
    drift,
  }: {
    roles?: string[];
    drift?: "tier prefix" | "mounted route";
  } = {}) {
    const logger = pino({ enabled: false });
    const auditService = createAdminAuditService({ auditRepository: createAuditRepository(getPostgres().db) });
    const searchAuditLogsForAdmin = mock(auditService.searchAuditLogsForAdmin);
    const auditRoute = createAuditRoute(createAuditAdapter({ auditService: { searchAuditLogsForAdmin } }));
    const user = {
      id: 1,
      username: "audit-actor",
      name: "Audit Actor",
      userType: UserType.Formal,
      status: UserStatus.Enable,
      mobile: null,
      wxId: null,
      orderNum: 0,
      isDelete: false,
      createTime: new Date(),
      updateTime: new Date(),
      employments: [],
      roleNames: {},
      roles,
    } satisfies UserDetailDto;
    const token = randomUUID();
    const subjectIdentifier = randomUUID();
    const transitionId = randomUUID();
    const principal = {
      userSessionId: randomUUID(),
      subjectIdentifier,
      subjectContext: encodeSubjectAccessContext({ version: 1, subjectIdentifier, transitionId }),
    };
    function unexpectedRevocation(): never {
      throw new Error("The fixture session should not be revoked");
    }
    const authentication = createAdminRootAuthenticationHandlers({
      config: { allowedClientCodes: ["iam-admin"] },
      resolveRoot: async (bearer) => (bearer === token ? principal : null),
      subjectAccess: createSubjectAccessOperations({
        barrier: { readCommittedTransitionId: async () => transitionId },
        revocation: {
          revokePrincipalSession: unexpectedRevocation,
          revokeUserSessions: unexpectedRevocation,
        },
      }),
      userService: {
        async getUserDetailForPermittedAdmin(operation, identifier) {
          operation.requirePermission(identifier);
          return user;
        },
      },
    });
    const policy = createAdminAuthorizationPolicy({
      hrAdministrationScopeResolver: { resolveForActor: async () => null },
      logger,
    });
    const middlewares = createAdminMiddlewares(
      authentication,
      createAdminAuthorizationContextHandler(policy),
      createAdminRestAuthorizationHandler(surface),
    );
    if (drift === "tier prefix") {
      middlewares.unshift(async (c, next) => {
        c.set("tierBasePath", "/adm");
        await next();
      });
    }
    const mount = drift === "mounted route" ? "/moved" : "";
    const app = createApp(appConfig, {
      env: { nodeEnv: "development" },
      logger,
      routes: {
        "./src/routes/admin/audit/audit.index.ts": {
          default: mount ? createRouter().route(mount, auditRoute) : auditRoute,
        },
      },
      middlewares: { "./src/routes/admin/_middleware.ts": { default: middlewares } },
    });
    const headers = { Client: "iam-admin", Authorization: token };
    function requestAuditSearch(pageNum: number) {
      return app.request(`/admin${mount}/audit-logs/search`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ conditions: {}, pageNum }),
      });
    }
    return { app, headers, requestAuditSearch, searchAuditLogsForAdmin };
  }

  test("lets an authorized actor reach validation and query audit logs", async () => {
    const f = fixture();

    const invalid = await f.requestAuditSearch(0);
    expect(invalid.status).toBe(422);
    expect(f.searchAuditLogsForAdmin).not.toHaveBeenCalled();

    const valid = await f.requestAuditSearch(1);
    expect(valid.status).toBe(200);
    expect(await valid.json()).toMatchObject({ code: 200, data: { pageNum: 1, result: [] } });
    expect(f.searchAuditLogsForAdmin).toHaveBeenCalledTimes(1);
  });

  test("denies an authenticated actor without Admin permissions before validating the body", async () => {
    const f = fixture({ roles: ["iam:user"] });

    const response = await f.requestAuditSearch(0);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject(forbidden);
    expect(f.searchAuditLogsForAdmin).not.toHaveBeenCalled();
  });

  test.each(["tier prefix", "mounted route"] as const)(
    "denies %s drift before validation or the handler",
    async (drift) => {
      const f = fixture({ drift });

      for (const pageNum of [0, 1]) {
        const response = await f.requestAuditSearch(pageNum);

        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject(forbidden);
      }
      expect(f.searchAuditLogsForAdmin).not.toHaveBeenCalled();
    },
  );

  test("returns 404 for an authenticated request to an unknown Admin path", async () => {
    const f = fixture({ roles: ["iam:user"] });

    const response = await f.app.request("/admin/definitely-not-a-route", { headers: f.headers });

    expect(response.status).toBe(404);
  });

  test("serves the non-production Admin OpenAPI document without authentication", async () => {
    const f = fixture();

    const response = await f.app.request("/admin/doc");

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ openapi: "3.1.0" });
  });
});
