import { z } from "zod";
import { type CapturedSession, type ClientSession, SessionStorageError, type UserSession } from "./model";
import { SESSION_SCRIPT } from "./scripts";

export interface SessionRedis {
  eval: (script: string, keyCount: number, ...args: Array<string | number>) => Promise<unknown>;
}

const replySchema = z.object({
  status: z.string(),
  observedAt: z.number().int().nonnegative(),
  value: z.unknown().optional(),
});

type SessionStorageRequest =
  | { action: "time" }
  | { action: "create"; record: Omit<UserSession, "createdAt" | "authTime" | "expiresAt">; digest: string; ttl: number }
  | ({ action: "resolveUser"; neutral?: boolean } & ({ digest: string } | { id: string }))
  | { action: "open"; parent: UserSession; record: Omit<ClientSession, "createdAt" | "authorizedAt">; ttl: number }
  | { action: "resolveClient"; id: string; userSessionId: string; clientId: string; neutral?: boolean }
  | {
      action: "renewClient";
      target: { id: string; instance: string; userSessionId: string; clientId: string };
      ttl: number;
    }
  | { action: "reauthenticate"; target: CapturedSession; amr: string[] }
  | { action: "revoke"; target: CapturedSession }
  | { action: "capture"; index: string; id: string; offset: number; limit: number }
  | {
      action: "list";
      kind: "userSession" | "clientSession";
      subjectIdentifier?: string;
      userSessionId?: string;
      offset: number;
      limit: number;
    };

export interface SessionStorage {
  execute(request: SessionStorageRequest): Promise<z.infer<typeof replySchema>>;
}

export function createSessionStorage(redis: SessionRedis, namespace: string): SessionStorage {
  const prefix = `${namespace}:unified:v1:`;
  async function execute(request: SessionStorageRequest) {
    let raw: unknown;
    try {
      raw = await redis.eval(SESSION_SCRIPT, 0, prefix, JSON.stringify(request));
    } catch (cause) {
      // A transport rejection does not prove whether Redis executed a mutation.
      throw new SessionStorageError("unknown", { cause });
    }
    try {
      if (typeof raw !== "string") throw new Error("Invalid Redis session reply");
      return replySchema.parse(JSON.parse(raw));
    } catch (cause) {
      throw new SessionStorageError("unknown", { cause });
    }
  }
  return { execute };
}
