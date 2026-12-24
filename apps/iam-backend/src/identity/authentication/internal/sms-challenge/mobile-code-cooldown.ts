import { normalizeMobileNumber } from "@iam/contracts-auth";

export function mobileCodeCooldownKey(phone: string) {
  return `mobile-code-cooldown:${normalizeMobileNumber(phone)}`;
}
