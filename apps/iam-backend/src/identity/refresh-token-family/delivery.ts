import type { RefreshTokenFamilyPort } from "./port";

async function boundedRevocation<Status extends string>(
  timeoutMs: number,
  revoke: () => Promise<{ kind: Status }>,
): Promise<Status | "unknown"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      revoke().then(({ kind }) => kind),
      new Promise<"unknown">((resolve) => {
        timer = setTimeout(resolve, timeoutMs, "unknown");
      }),
    ]);
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

export function revokeRefreshOnReplay(
  store: Pick<RefreshTokenFamilyPort<unknown>, "revokeOnReplay">,
  refreshToken: string,
  clientCode: string,
  timeoutMs: number,
) {
  return boundedRevocation(timeoutMs, () => store.revokeOnReplay(refreshToken, clientCode));
}

export async function rotateAndDeliver<Payload, T>(
  store: Pick<RefreshTokenFamilyPort<Payload>, "rotateOrClaimGrace" | "revokeFamily">,
  input: Parameters<typeof store.rotateOrClaimGrace>[0],
  timeoutMs: number,
  deliver: (payload: Payload) => Promise<T> | T,
) {
  let result: Awaited<ReturnType<typeof store.rotateOrClaimGrace>>;
  try {
    result = await store.rotateOrClaimGrace(input);
  } catch (error) {
    return { kind: "store_failed", error } as const;
  }
  if (result.kind === "replayed") return { kind: "replayed", status: "revoked" } as const;
  if (result.kind === "grace_conflict") return result;
  if (result.kind !== "rotated" && result.kind !== "grace_hit") return { kind: "invalid" } as const;
  try {
    return { kind: "delivered", value: await deliver(result.payload) } as const;
  } catch (error) {
    if (input.graceWindowMs > 0) return { kind: "delivery_retriable", error } as const;
    const status = await boundedRevocation(timeoutMs, () => store.revokeFamily(result.familyId));
    return { kind: "delivery_compensated", error, status } as const;
  }
}
