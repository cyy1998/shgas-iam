import { HttpStatusCodes } from "@iam/contracts/http";
import { createMiddleware } from "hono/factory";

export function validateDirectorySearchBody(createValidationError: () => Error) {
  return createMiddleware(async (c, next) => {
    if (c.req.raw.body === null) throw createValidationError();
    await next();
    if (c.res.status === HttpStatusCodes.BAD_REQUEST) throw createValidationError();
  });
}
