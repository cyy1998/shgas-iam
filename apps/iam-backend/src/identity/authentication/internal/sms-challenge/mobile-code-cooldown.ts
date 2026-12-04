export function mobileCodeCooldownKey(phone: string) {
  return `mobile-code-cooldown:${phone.trim()}`;
}
