import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { RefreshTokenFamilyPort } from "@backend/identity/refresh-token-family";
import {
  type ClientSession,
  createSessionKernel,
  type SessionStorage,
  type UserSession,
} from "@backend/identity/session-kernel";
import {
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";

export function unexpected(): never {
  throw new Error("Unexpected operation in protocol lifecycle");
}

const now = 1_750_000_000_000;

function sessionStorage(): SessionStorage {
  let root: UserSession;
  let bearerDigest: string;
  let child: ClientSession;
  const reply = (status: string, value?: unknown) => ({ status, observedAt: now, value });
  return {
    async execute(request) {
      switch (request.action) {
        case "time":
          return reply("time");
        case "create":
          root = { ...request.record, authTime: now, createdAt: now, expiresAt: now + request.ttl };
          bearerDigest = request.digest;
          return reply("created", root);
        case "resolveUser":
          if ("id" in request ? request.id !== root.userSessionId : request.digest !== bearerDigest)
            return reply("missing");
          if (request.neutral) return reply("record", root);
          return root.state === "active" ? reply("resolved", root) : reply("terminated");
        case "open":
          if (request.parent.instance !== root.instance || root.state !== "active") return reply("mismatch");
          child = {
            ...request.record,
            createdAt: now,
            authorizedAt: now,
            expiresAt: Math.min(root.expiresAt, now + request.ttl),
          };
          return reply("created", child);
        case "resolveClient":
          if (
            request.id !== child.clientSessionId ||
            request.clientId !== child.clientId ||
            request.userSessionId !== root.userSessionId
          )
            return reply("mismatch");
          if (request.neutral) return reply("record", child);
          if (root.state !== "active" || child.state !== "active") return reply("terminated");
          return reply("resolved", { userSession: root, clientSession: child });
        case "renewClient":
          if (request.target.instance !== child.instance) return reply("replaced");
          child.expiresAt = Math.min(root.expiresAt, now + request.ttl);
          return reply("renewed", { userSession: root, clientSession: child });
        case "revoke": {
          const target = request.target.kind === "userSession" ? root : child;
          if (target.instance !== request.target.instance) return reply("replaced");
          target.state = "terminated";
          return reply("terminated");
        }
        default:
          return unexpected();
      }
    },
  };
}

export async function login() {
  const subjectIdentifier = randomUUID();
  const operations = createSubjectAccessOperations({
    store: {
      read: async (id) =>
        id === subjectIdentifier ? { kind: "present", enabled: true, accessVersion: 2 } : { kind: "absent" },
    },
  });
  const kernel = createSessionKernel<SubjectAccessOperation>({
    storage: sessionStorage(),
    readSessionTtls: async () => ({ userSessionTtlSeconds: 3600, clientSessionTtlSeconds: 1800 }),
    assertOperationActive: requireSubjectAccessOperation,
  });
  const { bearer } = await operations.run(async (operation) =>
    kernel.forOperation(operation).createUserSession({
      subjectIdentifier,
      subjectContext: await operation.acquireForLogin(subjectIdentifier),
      amr: ["pwd"],
    }),
  );
  const subjectFacts = {
    read: async (id: string) =>
      id === subjectIdentifier
        ? {
            subjectIdentifier,
            sourceVersion: "1",
            profile: { username: "mei", name: "梅", phone: null },
            employments: [],
          }
        : null,
  };
  return { kernel, run: operations.run, globalSessionToken: bearer, subjectIdentifier, subjectFacts };
}

type Locator = { codeId: string; userSessionId: string; clientSessionId: string };

export function memoryCodes<Code extends Locator>(client: (code: Code) => string, issuer?: string) {
  const pending = new Map<string, string>();
  const used = new Map<string, { tokenDigest: string; refreshFamilyId?: string; issuer?: string }>();
  const key = (id: string, code: Locator) =>
    JSON.stringify([id, code.codeId, code.userSessionId, code.clientSessionId]);
  return {
    async saveCode(code: Code) {
      pending.set(key(client(code), code), JSON.stringify(code));
    },
    async takeCode(id: string, locator: Locator) {
      const index = key(id, locator);
      const raw = pending.get(index);
      if (raw && pending.delete(index)) return { kind: "code", raw, now } as const;
      const replay = used.get(index);
      return replay ? ({ kind: "replayed", ...replay } as const) : ({ kind: "missing" } as const);
    },
    async saveCodeTombstone(code: Code, tokenDigest: string, refreshFamilyId?: string) {
      used.set(key(client(code), code), { tokenDigest, refreshFamilyId, issuer });
    },
    saveContinuation: unexpected,
    readContinuation: unexpected,
    consumeContinuation: unexpected,
  };
}

export const clientAuthRateLimiter = {
  checkBlocked: async () => ({ blocked: false as const }),
  recordFailure: unexpected,
  clear: async () => {},
};

const digest = (bearer: string) => createHash("sha256").update(bearer).digest("hex");

export function memoryTokens<RecordType, Payload, Metadata>(
  prefix: string,
  parse: (record: unknown) => RecordType,
  metadata: (input: Record<string, string>) => Metadata,
) {
  const access = new Map<string, RecordType>();
  const tokens = {
    async save(bearer: string, record: RecordType) {
      access.set(digest(bearer), record);
    },
    async read(bearer: string) {
      return access.get(digest(bearer)) ?? null;
    },
    async remove(bearer: string, record: RecordType) {
      const current = access.get(digest(bearer));
      if (!current) return "missing" as const;
      if (current !== record) return "replaced" as const;
      access.delete(digest(bearer));
      return "removed" as const;
    },
    async revokeByDigest(key: string) {
      return access.delete(key) ? ("removed" as const) : ("missing" as const);
    },
  };

  type Store = RefreshTokenFamilyPort<Payload, Metadata>;
  type Issue = Parameters<Store["issueFamily"]>[0];
  const families = new Map<string, Issue>();
  const issued = new Map<string, string>();
  function revoke(familyId: string) {
    const family = families.get(familyId);
    if (!family) return { kind: "missing" } as const;
    families.delete(familyId);
    return {
      kind: "revoked",
      familyId,
      revokedCurrentRefresh: true,
      revokedCurrentAccess: access.delete(family.currentAccessDigest),
    } as const;
  }
  const refreshTokens: Store = {
    generateBearer: () => prefix + randomBytes(32).toString("base64url"),
    async issueFamily(input) {
      families.set(input.familyId, input);
      issued.set(input.refreshToken, input.familyId);
      return { kind: "issued", familyId: input.familyId, generation: 1, now, expiresAt: input.expiresAt };
    },
    async inspect(bearer, clientId) {
      const family = families.get(issued.get(bearer) ?? "");
      if (!family || family.clientId !== clientId) return { kind: "missing" };
      return {
        kind: family.refreshToken === bearer ? "active" : "replayed",
        family: { ...family, metadata: metadata(family.metadata) },
      };
    },
    async rotateOrClaimGrace(input) {
      const family = families.get(input.familyId);
      if (!family || family.refreshToken !== input.oldRefreshToken) return { kind: "missing" };
      access.set(input.newAccessTokenDigest, parse(JSON.parse(input.newAccessTokenValue)));
      issued.set(input.newRefreshToken, family.familyId);
      families.set(family.familyId, {
        ...family,
        refreshToken: input.newRefreshToken,
        currentAccessDigest: input.newAccessTokenDigest,
        metadata: input.nextMetadata,
      });
      return { kind: "rotated", familyId: family.familyId, generation: 2, now, expiresAt: input.newRefreshExpiresAt };
    },
    revokeFamily: async (familyId) => revoke(familyId),
    async revokeOnReplay(bearer, clientId) {
      const family = families.get(issued.get(bearer) ?? "");
      if (!family || family.clientId !== clientId || family.refreshToken === bearer) return { kind: "mismatch" };
      return revoke(family.familyId);
    },
    async compensateIssuedFamily(familyId, bearer) {
      if (families.get(familyId)?.refreshToken !== bearer) return { kind: "mismatch" };
      families.delete(familyId);
      return { kind: "removed", familyId };
    },
  };
  return { tokens, refreshTokens };
}
