import { z } from "zod";

export const authenticationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reusable") }),
  z.strictObject({ kind: z.literal("required") }),
  z.strictObject({ kind: z.literal("authenticated"), userSessionId: z.uuid() }),
]);

export type Authentication = z.infer<typeof authenticationSchema>;
export type LoginResume<Saved> = { handle: string; browserBinding: string; saved: Saved };

type Request = { prompt?: string; maxAge?: number };
type Observation = { observedAt: number; userSession: { userSessionId: string; authTime: number } };

export function initialAuthentication({ prompt, maxAge }: Request): Authentication {
  return prompt?.split(" ").includes("login") || maxAge === 0 ? { kind: "required" } : { kind: "reusable" };
}

export function isAuthenticationTooOld(maxAge: number | undefined, { observedAt, userSession }: Observation) {
  return maxAge !== undefined && maxAge > 0 && observedAt - userSession.authTime > maxAge * 1000;
}

export function authenticationDecision(
  { authentication, authorization }: { authentication: Authentication; authorization: Request },
  parent: Observation | null,
): "continue" | "login" | "restart" {
  if (authentication.kind === "authenticated" && authentication.userSessionId !== parent?.userSession.userSessionId)
    return "restart";
  if (!parent || authentication.kind === "required" || isAuthenticationTooOld(authorization.maxAge, parent))
    return "login";
  return "continue";
}
