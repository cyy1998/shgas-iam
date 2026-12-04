import { getContextValue } from "@iam/api-core/core/request-context";
import * as resp from "@iam/contracts-core/http";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { InternalUserDocumentQueryService } from "@iam/documents/user";
import { InternalUserDocumentSearchUnavailableError } from "@iam/documents/user";
import { type UserDocumentSearchService, UserDocumentSearchUnavailableError } from "@iam/documents/user/query";
import { AuthzUnauthorizedError } from "@iam/runtime/errors";
import { getApiAuditRequestContext, getInternalAuditActor } from "@integration-api/services/audit/audit.context";
import type { RegisterPurveyorContactUseCase } from "@integration-api/use-cases/internal/register-purveyor-contact/register-purveyor-contact.use-case";
import { createInternalHandlerBudget } from "../_handler-budget";
import type { UserRouteHandler } from "./user.type";

export { INTERNAL_HANDLER_TIMEOUT_MS as INTERNAL_USER_HANDLER_TIMEOUT_MS } from "../_handler-budget";

export interface CreateUserHandlersDeps {
  handlerBudgetMs?: number;
  registerPurveyorContact: Pick<RegisterPurveyorContactUseCase, "execute">;
  userDocumentSearch: Pick<UserDocumentSearchService, "searchParsedDocuments">;
  internalUserDocumentQuery: Pick<InternalUserDocumentQueryService, "getDetailByUsername">;
}

export function createUserHandlers(deps: CreateUserHandlersDeps) {
  const runWithinBudget = createInternalHandlerBudget(deps.handlerBudgetMs);

  const userInfo: UserRouteHandler<"userInfo"> = async (c) => {
    const { username } = c.req.valid("param");
    const client = getContextValue<{ clientCode: string }>(c, "clientDto");
    if (!client?.clientCode) throw new AuthzUnauthorizedError();
    const data = await runWithinBudget(
      (startQuery) => deps.internalUserDocumentQuery.getDetailByUsername(username, client.clientCode, startQuery),
      (failureStage) => new InternalUserDocumentSearchUnavailableError({ failureStage, errorClass: "TimeoutError" }),
    );
    return c.json(resp.ok(data), HttpStatusCodes.OK);
  };

  const usersSearchDsl: UserRouteHandler<"usersSearchDsl"> = async (c) => {
    const request = c.req.valid("json");
    const client = getContextValue<{ clientCode: string }>(c, "clientDto");
    if (!client?.clientCode) throw new AuthzUnauthorizedError();
    const data = await runWithinBudget(
      (startQuery) => deps.userDocumentSearch.searchParsedDocuments(request, client.clientCode, startQuery),
      (failureStage) => new UserDocumentSearchUnavailableError({ failureStage, errorClass: "TimeoutError" }),
    );
    return c.json(resp.ok(data), HttpStatusCodes.OK);
  };

  const contactRegister: UserRouteHandler<"contactRegister"> = async (c) => {
    const input = c.req.valid("json");
    const result = await deps.registerPurveyorContact.execute(input, {
      actor: getInternalAuditActor(c),
      requestContext: getApiAuditRequestContext(c),
    });
    return c.json(resp.ok(result), HttpStatusCodes.OK);
  };

  return {
    contactRegister,
    userInfo,
    usersSearchDsl,
  };
}

export type UserHandlers = ReturnType<typeof createUserHandlers>;
