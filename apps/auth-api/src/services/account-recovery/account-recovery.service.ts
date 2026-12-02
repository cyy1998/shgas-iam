import type { AccountRecoveryServiceDeps } from "./account-recovery.port";
import type { BoundRecoveryAccount } from "./account-recovery.type";

export function createAccountRecoveryService(deps: AccountRecoveryServiceDeps) {
  async function resolveBoundAccount(username: string, phoneNumber?: string): Promise<BoundRecoveryAccount | null> {
    const user = await deps.userLookup.getActiveUserByUsername(username);
    if (!user?.mobile) return null;
    if (phoneNumber !== undefined && phoneNumber !== user.mobile && phoneNumber !== maskBoundMobile(user.mobile)) {
      return null;
    }
    return {
      id: user.id,
      username: user.username,
      name: user.name,
      subjectIdentifier: user.subjectIdentifier,
      mobile: user.mobile,
    };
  }

  return { resolveBoundAccount };
}

export type AccountRecoveryService = ReturnType<typeof createAccountRecoveryService>;

function maskBoundMobile(mobile: string): string {
  if (mobile.length <= 7) {
    return mobile.replace(/.(?=.{2})/g, "*");
  }
  return `${mobile.slice(0, 3)}****${mobile.slice(-4)}`;
}
