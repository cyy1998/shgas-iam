import { z } from "@hono/zod-openapi";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import { createMiddleware } from "hono/factory";

export function validateDirectorySearchBody(createValidationError: () => Error) {
  return createMiddleware(async (c, next) => {
    if (c.req.raw.body === null) throw createValidationError();
    await next();
    if (c.res.status === HttpStatusCodes.BAD_REQUEST) throw createValidationError();
  });
}

/** Parse successful requests once. Use the transport schema to preserve validation errors and OpenAPI. */
export function parseDirectorySearchBody<Schema extends z.ZodType>(options: {
  request: Schema;
  transport: z.ZodType;
  component: string;
  validationError: () => Error;
}) {
  return z
    .unknown()
    .transform((input, context): z.output<Schema> => {
      const parsed = options.request.safeParse(input);
      if (parsed.success) return parsed.data;
      const transport = options.transport.safeParse(input);
      if (transport.success) throw options.validationError();
      for (const issue of transport.error.issues) context.issues.push(issue as (typeof context.issues)[number]);
      return z.NEVER;
    })
    .meta({ $ref: `#/components/schemas/${options.component}` });
}
