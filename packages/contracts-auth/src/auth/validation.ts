export const MOBILE_NUMBER_REGEX = /^1[3-9][0-9]{9}$/u;

export function normalizeMobileNumber(value: string): string {
  return value.trim();
}

export function parseMobileNumber(value: string): string | null {
  const phone = normalizeMobileNumber(value);
  return MOBILE_NUMBER_REGEX.test(phone) ? phone : null;
}

export function getNewPasswordIssue(password: string): "too_short" | "missing_letter_or_digit" | null {
  if (password.length < 8) return "too_short";
  if (!/[a-z]/i.test(password) || !/[0-9]/.test(password)) return "missing_letter_or_digit";
  return null;
}
