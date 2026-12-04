import type { DelegationService } from "@backend/directory/delegation";
import { getContextValue } from "@backend/platform/http/core/request-context";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import {
  getApiAuditRequestContext,
  getInternalAuditActor,
} from "@backend/surfaces/integration/services/audit/audit.context";
import {
  CLIENT_DELEGATION_RESOLUTION_INPUT_NOT_FOUND_MESSAGE,
  ClientDelegationResolutionInputNotFoundError,
  ClientDelegationResolutionUnavailableError,
} from "@backend/surfaces/integration/use-cases/internal/resolve-client-delegations/resolve-client-delegations.error";
import type { ResolveClientDelegationsUseCase } from "@backend/surfaces/integration/use-cases/internal/resolve-client-delegations/resolve-client-delegations.use-case";
import * as resp from "@iam/contracts-core/http";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { Context } from "hono";
import { createInternalHandlerBudget } from "../_handler-budget";
import type { DelegationRouteHandler } from "./delegation.type";

export { INTERNAL_HANDLER_TIMEOUT_MS as CLIENT_DELEGATION_RESOLUTION_HANDLER_TIMEOUT_MS } from "../_handler-budget";

export interface CreateDelegationHandlersDeps {
  delegationService: Pick<DelegationService, "create" | "search" | "update">;
  resolveClientDelegations: Pick<ResolveClientDelegationsUseCase, "execute">;
}

export function createDelegationHandlers(deps: CreateDelegationHandlersDeps) {
  const runWithinBudget = createInternalHandlerBudget();

  const clientDelegationsResolve: DelegationRouteHandler<"clientDelegationsResolve"> = async (c) => {
    const input = c.req.valid("json");
    const { id: clientId } = internalClient(c);
    try {
      const data = await runWithinBudget(
        (startQuery) => {
          startQuery();
          return deps.resolveClientDelegations.execute({ ...input, clientId });
        },
        () =>
          new ClientDelegationResolutionUnavailableError({
            failureCategory: "handler-timeout",
            context: {
              orgCode: input.orgCode,
              clientId,
              usernameCount: input.usernames.length,
            },
          }),
      );
      return c.json(resp.ok(data), HttpStatusCodes.OK);
    } catch (error) {
      if (error instanceof ClientDelegationResolutionInputNotFoundError) {
        return c.json(
          resp.fail(error.code, CLIENT_DELEGATION_RESOLUTION_INPUT_NOT_FOUND_MESSAGE, error.missingInputs),
          HttpStatusCodes.NOT_FOUND,
        );
      }
      throw error;
    }
  };

  const clientDelegationsQuery: DelegationRouteHandler<"clientDelegationsQuery"> = async (c) => {
    const query = c.req.valid("json");
    const data = await deps.delegationService.search(query, { kind: "client", clientId: internalClient(c).id });
    return c.json(resp.ok(data), HttpStatusCodes.OK);
  };

  const clientDelegationUpdate: DelegationRouteHandler<"clientDelegationUpdate"> = async (c) => {
    const { id } = c.req.valid("param");
    const dto = c.req.valid("json");
    await deps.delegationService.update(
      id,
      dto,
      { kind: "client", clientId: internalClient(c).id },
      {
        actionPrefix: "internal",
        actor: getInternalAuditActor(c),
        requestContext: getApiAuditRequestContext(c),
      },
    );
    return c.json(resp.ok(true), HttpStatusCodes.OK);
  };

  const clientDelegationSet: DelegationRouteHandler<"clientDelegationSet"> = async (c) => {
    const dto = c.req.valid("json");
    const data = await deps.delegationService.create(
      dto,
      { kind: "client", clientId: internalClient(c).id },
      {
        actionPrefix: "internal",
        actor: getInternalAuditActor(c),
        requestContext: getApiAuditRequestContext(c),
      },
    );
    return c.json(resp.ok(data.result), HttpStatusCodes.OK);
  };

  return {
    clientDelegationsResolve,
    clientDelegationSet,
    clientDelegationUpdate,
    clientDelegationsQuery,
  };
}

export type DelegationHandlers = ReturnType<typeof createDelegationHandlers>;

function internalClient(c: Context) {
  const client = getContextValue<{ id: number; clientCode: string }>(c, "clientDto");
  if (!client || !Number.isInteger(client.id)) throw new AuthzUnauthorizedError();
  return client;
}
