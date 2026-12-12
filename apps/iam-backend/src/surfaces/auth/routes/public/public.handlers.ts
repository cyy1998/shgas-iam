import type { AuthUserFacts } from "@backend/directory/user/auth-facts";
import type { UserSelfCommands } from "@backend/identity/credentials";
import { getAuditRequestContext } from "@backend/platform/http/audit-request-context";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import * as resp from "@iam/contracts-core/http";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { PublicRouteHandler } from "./public.type";

export interface CreatePublicHandlersDeps {
  commands: UserSelfCommands;
  getSelfAccount: AuthUserFacts["getSelfAccountBySubjectIdentifier"];
}

export function createPublicHandlers(deps: CreatePublicHandlersDeps) {
  async function resolveAccount(subjectIdentifier: string) {
    const account = await deps.getSelfAccount(subjectIdentifier);
    if (account === null) {
      throw new AuthzUnauthorizedError("未登录");
    }
    return account;
  }

  const passwordChange: PublicRouteHandler<"passwordChange"> = async (c) => {
    const { oldPassword, newPassword } = c.req.valid("json");
    const account = await resolveAccount(c.get("subjectIdentifier"));
    const data = await deps.commands.setPassword(account, oldPassword, newPassword, {
      requestContext: getAuditRequestContext(c, "auth-api"),
    });
    return c.json(resp.ok(data), HttpStatusCodes.OK);
  };

  const mobileSet: PublicRouteHandler<"mobileSet"> = async (c) => {
    const { phoneNumber, code } = c.req.valid("json");
    const account = await resolveAccount(c.get("subjectIdentifier"));
    await deps.commands.setMobile(account.id, phoneNumber, code, {
      requestContext: getAuditRequestContext(c, "auth-api"),
    });
    return c.json(resp.ok(true), HttpStatusCodes.OK);
  };

  const mobileSendCode: PublicRouteHandler<"mobileSendCode"> = async (c) => {
    const { phoneNumber } = c.req.valid("json");
    const account = await resolveAccount(c.get("subjectIdentifier"));
    const data = await deps.commands.sendBindingCode(account.id, phoneNumber, {
      requestContext: getAuditRequestContext(c, "auth-api"),
    });
    return c.json(resp.ok(data), HttpStatusCodes.OK);
  };

  return {
    mobileSendCode,
    mobileSet,
    passwordChange,
  };
}
